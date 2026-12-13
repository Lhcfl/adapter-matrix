import {
  Adapter,
  Bot,
  Context,
  h,
  HTTP,
  Schema,
  type Universal,
} from '@satorijs/core'

import { MatrixConnection } from './connection.ts'
import { MessageRecorder } from './debug.ts'
import {
  COMMAND_DESCRIPTION_EVENT,
  commandStateKey,
  encodeCommandDescription,
  type CommandDescriptionContent,
} from './msc4391.ts'
import {
  decodeChannel,
  decodeGuild,
  decodeInvite,
  decodeMember,
  decodeMessage,
  decodeUser,
  dispatchEvent,
} from './decoder.ts'
import { MatrixMessageEncoder } from './encoder.ts'
import { MatrixRenderer } from './renderer.ts'
import type {
  MatrixEvent,
  PowerLevels,
  RoomAvatarContent,
  RoomCreateContent,
  RoomMemberContent,
  RoomMessageContent,
  RoomNameContent,
  SpaceChildContent,
} from './types.ts'

export interface MatrixConfig extends HTTP.Config {
  homeserverUrl: string
  accessToken: string
  /** 保存 sync token 的目录；不填则只用内存存储（每次重启都会重新同步） */
  dataDir?: string
  /** 收到邀请后自动进房 */
  autoJoin?: boolean
  /** 调试用：把收到的每条消息以 JSONL 追加到该文件（内容含消息正文） */
  debugLog?: string
  /** MSC4391：把命令描述作为状态事件发布到房间（会在房间里写状态事件） */
  advertiseCommands?: boolean
  /** 只在这些房间里发布命令描述（留空 = 所有已加入房间），便于灰度验证 */
  advertiseCommandsRooms?: string[]
}

/** cordis 通过 `plugin.Config` 做配置校验，所以这里用 static 而不是 TS namespace */
export const MatrixConfigSchema: Schema<MatrixConfig> = Schema.intersect([
  HTTP.createConfig('https://matrix.example.org'),
  Schema.object({
    homeserverUrl: Schema.string()
      .description('Homeserver 地址，例如 `https://matrix.example.org`。')
      .required(),
    accessToken: Schema.string()
      .description('机器人的 access token。')
      .role('secret')
      .required(),
    dataDir: Schema.string()
      .description('保存 sync token 与房间缓存的目录。留空则使用内存存储。'),
    autoJoin: Schema.boolean()
      .description('收到邀请后自动加入房间。')
      .default(true),
    debugLog: Schema.string()
      .description('调试用：把收到的消息以 JSONL 追加到该文件。'),
    advertiseCommands: Schema.boolean()
      .description('按 MSC4391 把命令描述作为房间状态事件发布。')
      .default(false),
    advertiseCommandsRooms: Schema.array(Schema.string())
      .description('只在这些房间发布命令描述（留空 = 所有已加入房间）。')
      .role('table'),
      
  }),
]) as any

export class MatrixBot<C extends Context = Context> extends Bot<C, MatrixConfig> {
  // MatrixBot 比基类多出字段，构造签名逆变检查过不去，只能显式收窄
  static MessageEncoder = MatrixMessageEncoder as unknown as typeof Bot.MessageEncoder
  static Config = MatrixConfigSchema
  static inject = ['http']

  connection: MatrixConnection
  /** 早于该时间戳的事件一律忽略，避免重启后回放历史消息 */
  ignoreBefore = 0
  /** MSC4391 命令描述：state_key -> content */
  private commandDescriptions = new Map<string, CommandDescriptionContent>()
  /** 已发布过的内容，避免每个房间重复发同样的状态事件 */
  private publishedDescriptions = new Map<string, Map<string, string>>()
  /** 已处理过的邀请，避免「sync 事件」和「启动补拉」重复处理 */
  private handledInvites = new Set<string>()
  /** displayname 不长变，缓存一分钟足够，也避免每条消息都拉 /state */
  private static readonly MEMBER_CACHE_TTL = 60_000

  constructor(ctx: C, config: MatrixConfig) {
    super(ctx, config, 'matrix')
    const homeserverUrl = config.homeserverUrl.replace(/\/+$/, '')
    this.connection = new MatrixConnection(
      MatrixConnection.createClient(homeserverUrl, config.accessToken, config.dataDir),
      homeserverUrl,
      this.logger,
    )
    ctx.plugin(MatrixAdapter, this)
  }

  async initialize(callback: (bot: this) => Promise<void>) {
    await this.getLogin()
    const storage = this.connection.client.storageProvider
    if (!storage.getSyncToken()) {
      // 首次同步会拿到一段时间的历史消息，跳过它们
      this.ignoreBefore = Date.now()
    }
    await callback(this)
    this.logger.debug('connected to %c', this.userId)
    this.online()
  }

  async getLogin(): Promise<Universal.Login> {
    const userId = await this.connection.userId
    const profile = await this.connection.getProfile(userId)
    this.user = decodeUser(this, userId, profile)
    return this.toJSON()
  }

  // #region 消息

  async getMessage(channelId: string, messageId: string): Promise<Universal.Message> {
    const event = await this.connection.event(channelId, messageId)
    const message = await decodeMessage(this, event as unknown as MatrixEvent<RoomMessageContent>)
    if (!message) throw new Error(`unsupported message: ${messageId}`)
    return message
  }

  async getMessageList(channelId: string, next?: string, direction: Universal.Direction = 'before', limit?: number, order: Universal.Order = 'asc') {
    const dir = direction === 'after' ? 'f' : 'b'
    const response = await this.connection.messages(channelId, { from: next, dir, limit })
    // 注意 filter 要在 await 之后：.map() 返回的是 Promise，全部是 truthy，
    // 先 filter 等于没过滤。decodeMessage 对非消息事件（成员、状态、redaction 等）返回
    // undefined，直接塞进 data 会让调用方在 page.data[i].timestamp 上炸掉。
    const decoded = await Promise.all(
      (response.chunk ?? []).map((event) => decodeMessage(this, { room_id: channelId, ...event })),
    )
    const data = decoded.filter((message): message is Universal.Message => Boolean(message))
    // Matrix 的 chunk 顺序与 dir 一致：dir=b 时是最新在前
    data.reverse()
    if (order === 'desc') data.reverse()
    return { data: data as Universal.Message[], prev: response.start, next: response.end }
  }

  async editMessage(channelId: string, messageId: string, content: h.Fragment) {
    const renderer = new MatrixRenderer()
    await renderer.render(h.normalize(content))
    const rendered = renderer.result()
    if (rendered.media.length) throw new Error("can't edit a message into a media message")
    await this.connection.sendMessage(channelId, {
      body: rendered.body,
      html: rendered.html,
      mentions: rendered.mentions,
      mentionRoom: rendered.mentionRoom,
      replaceOf: messageId,
    })
  }

  async deleteMessage(channelId: string, messageId: string) {
    await this.connection.redact(channelId, messageId)
  }

  async createReaction(channelId: string, messageId: string, emojiId: string) {
    await this.connection.react(channelId, messageId, emojiId)
  }

  async deleteReaction(channelId: string, messageId: string, emojiId: string) {
    await this.connection.unreact(channelId, messageId, emojiId)
  }

  async createUpload(...uploads: Universal.Upload[]): Promise<string[]> {
    return Promise.all(uploads.map(async (upload) => {
      return this.connection.upload({
        data: new Uint8Array(upload.data as ArrayBuffer),
        type: upload.type || 'application/octet-stream',
        filename: upload.filename,
        msgtype: 'm.file',
      })
    }))
  }

  // #endregion

  // #region 用户与房间

  async getUser(userId: string): Promise<Universal.User> {
    const profile = await this.connection.getProfile(userId)
    return decodeUser(this, userId, profile)
  }

  async getFriendList(): Promise<Universal.List<Universal.Friend>> {
    // Matrix 没有好友模型，直接返回所有 DM 房间的对手方
    const rooms = await this.connection.joinedRooms()
    const data: Universal.Friend[] = []
    for (const roomId of rooms) {
      if (!this.connection.isDirect(roomId)) continue
      const members = await this.connection.members(roomId)
      for (const userId of Object.keys(members)) {
        if (userId === this.userId || members[userId]?.membership !== 'join') continue
        data.push({ user: decodeUser(this, userId), nick: members[userId]?.displayname })
      }
    }
    return { data }
  }

  private async roomName(roomId: string) {
    const content = (await this.connection.stateEvent(roomId, 'm.room.name')) as RoomNameContent | undefined
    return content?.name
  }

  private async roomAvatar(roomId: string) {
    const content = (await this.connection.stateEvent(roomId, 'm.room.avatar')) as RoomAvatarContent | undefined
    return content?.url
  }

  /** 房间成员状态缓存：消息事件里要拿 displayname，不能每条消息都拉一次 /state */
  private memberCache = new Map<string, { at: number; members: Record<string, RoomMemberContent> }>()

  /** 成员信息变了就把缓存废掉，下次消息重新拉（同一房间最多每分钟一次） */
  invalidateMembers(roomId: string) {
    this.memberCache.delete(roomId)
  }

  /** 取某个用户在该房间的成员事件内容；拿不到就返回 undefined，不抛错 */
  async resolveMember(roomId: string, userId: string): Promise<RoomMemberContent | undefined> {
    const cached = this.memberCache.get(roomId)
    if (cached && Date.now() - cached.at < MatrixBot.MEMBER_CACHE_TTL) return cached.members[userId]
    const members: Record<string, RoomMemberContent> = await this.connection
      .members(roomId)
      .catch(() => ({}))
    this.memberCache.set(roomId, { at: Date.now(), members })
    return members[userId]
  }

  async getGuild(guildId: string): Promise<Universal.Guild> {
    const [name, avatar] = await Promise.all([this.roomName(guildId), this.roomAvatar(guildId)])
    return decodeGuild(this, guildId, name, avatar)
  }

  async getGuildList(): Promise<Universal.List<Universal.Guild>> {
    const rooms = await this.connection.joinedRooms()
    const data = await Promise.all(
      rooms
        .filter((roomId) => !this.connection.isDirect(roomId))
        .map((roomId) => this.getGuild(roomId)),
    )
    return { data }
  }

  async getChannel(channelId: string): Promise<Universal.Channel> {
    return decodeChannel(this, channelId, await this.roomName(channelId))
  }

  async getChannelList(guildId: string): Promise<Universal.List<Universal.Channel>> {
    // Matrix 里「频道」只有 space 的子房间这一层关系
    const state = await this.connection.state(guildId)
    const children = (state as any[])
      .filter((event) => event.type === 'm.space.child')
      .map((event) => event.state_key as string)
    const joined = new Set(await this.connection.joinedRooms())
    const targets = children.length ? children.filter((id) => joined.has(id)) : []
    if (!targets.length) return { data: [await this.getChannel(guildId)] }
    const data = await Promise.all(targets.map((id) => this.getChannel(id)))
    return { data }
  }

  async isSpace(roomId: string): Promise<boolean> {
    const content = (await this.connection.stateEvent(roomId, 'm.room.create')) as RoomCreateContent | undefined
    return content?.type === 'm.space'
  }

  async getSpaceChildren(roomId: string): Promise<{ roomId: string; content: SpaceChildContent }[]> {
    const state = await this.connection.state(roomId)
    return (state as any[])
      .filter((event) => event.type === 'm.space.child')
      .map((event) => ({ roomId: event.state_key, content: event.content }))
  }

  async getGuildMemberList(guildId: string): Promise<Universal.List<Universal.GuildMember>> {
    const [members, levels] = await Promise.all([
      this.connection.members(guildId),
      this.connection.powerLevels(guildId),
    ])
    const data = Object.entries(members)
      .filter(([, content]) => content.membership === 'join')
      .map(([userId, content]) => ({
        ...decodeMember(this, userId, content),
        roles: [{ id: String(powerLevelOf(levels, userId)) }],
      }))
    return { data }
  }

  async getGuildMember(guildId: string, userId: string): Promise<Universal.GuildMember> {
    const members = await this.connection.members(guildId)
    const content = members[userId]
    if (!content) throw new Error(`member not found: ${userId}`)
    return decodeMember(this, userId, content)
  }

  async kickGuildMember(guildId: string, userId: string, permanent = false) {
    if (permanent) await this.connection.ban(guildId, userId)
    else await this.connection.kick(guildId, userId)
  }

  /** Matrix 没有静音，把对方权限压到 events_default 以下即可 */
  async muteGuildMember(guildId: string, userId: string) {
    await this.connection.client.setUserPowerLevel(userId, guildId, -1)
  }

  // #endregion

  // #region 房间管理

  /** 处理一个邀请：autoJoin 时自动进房，同时派发 guild-request 事件 */
  acceptInvite(roomId: string, event: MatrixEvent<RoomMemberContent>) {
    if (this.handledInvites.has(roomId)) return
    this.handledInvites.add(roomId)

    const session = decodeInvite(this, roomId, event)
    if (this.config.autoJoin) {
      this.connection.join(roomId).catch((error) => {
        this.logger.warn('failed to join %s: %s', roomId, error)
      })
    }
    session.setInternal('matrix', event)
    this.dispatch(session)
  }

  // #region MSC4391 命令描述

  /** koishi / satori 在有指令变化时调用，把描述发布到所有已加入房间 */
  async updateCommands(commands: Universal.Command[]) {
    if (this.config.advertiseCommands === false) return
    const descriptions = new Map<string, CommandDescriptionContent>()
    for (const command of commands) {
      if (command.name.includes('.')) continue
      for (const description of encodeCommandDescription(command)) {
        descriptions.set(commandStateKey(description.command, this.userId!), description)
      }
    }
    this.commandDescriptions = descriptions
    const targets = this.config.advertiseCommandsRooms?.length
      ? this.config.advertiseCommandsRooms
      : await this.connection.joinedRooms()
    for (const roomId of targets) {
      await this.publishCommandDescriptions(roomId)
    }
  }

  /**
   * 把命令描述作为房间状态事件发布（MSC4391 要求 command_description 是状态事件）。
   * 没有权限发送状态事件时只打日志，不影响其他功能。
   */
  async publishCommandDescriptions(roomId: string) {
    if (this.config.advertiseCommands === false) return
    if (!this.commandDescriptions.size) return
    const only = this.config.advertiseCommandsRooms
    if (only?.length && !only.includes(roomId)) return
    const published = this.publishedDescriptions.get(roomId) ?? new Map<string, string>()
    this.publishedDescriptions.set(roomId, published)

    // 先确认有权限写状态事件，避免每个房间都撞一次 M_FORBIDDEN
    const levels = await this.connection.powerLevels(roomId).catch(() => undefined)
    if (levels) {
      const required = levels.events?.[COMMAND_DESCRIPTION_EVENT] ?? levels.state_default ?? 50
      const mine = levels.users?.[this.userId!] ?? levels.users_default ?? 0
      if (mine < required) {
        this.logger.debug('skip command descriptions in %s: power level %d < %d', roomId, mine, required)
        return
      }
    }

    for (const [stateKey, content] of this.commandDescriptions) {
      const serialized = JSON.stringify(content)
      if (published.get(stateKey) === serialized) continue
      try {
        await this.connection.sendStateEvent(roomId, COMMAND_DESCRIPTION_EVENT, stateKey, content as unknown as Record<string, unknown>)
        published.set(stateKey, serialized)
      } catch (error: any) {
        this.logger.debug(
          'failed to publish command description %s in %s: %s',
          content.command, roomId, error?.errcode ?? error,
        )
        // 通常是没权限，别为每个命令都打一遍
        break
      }
    }
  }

  // #endregion

  async createDirectChannel(userId: string): Promise<Universal.Channel> {
    const roomId = await this.connection.createDm(userId)
    return decodeChannel(this, roomId, userId)
  }

  async handleGuildRequest(guildId: string, approve: boolean, _comment?: string) {
    if (approve) await this.connection.join(guildId)
    else await this.connection.leave(guildId)
  }

  // #endregion
}

export function powerLevelOf(levels: PowerLevels, userId: string): number {
  return levels.users?.[userId] ?? levels.users_default ?? 0
}

/** 只负责把 matrix-bot-sdk 的 sync 流接到 Bot 上。 */
export class MatrixAdapter<C extends Context = Context> extends Adapter<C, MatrixBot<C>> {
  static reusable = true

  bot: MatrixBot<C>

  constructor(ctx: C, bot: MatrixBot<C>) {
    super(ctx)
    this.bot = bot
  }

  async connect(bot: MatrixBot<C>) {
    const recorder = bot.config.debugLog ? new MessageRecorder(bot.config.debugLog) : undefined
    if (recorder) {
      bot.connection.recorder = recorder
      bot.logger.info('调试消息记录到 %c（含发出的消息）', recorder.file)
    }

    await bot.initialize(async (bot) => {
      const { client } = bot.connection

      client.on('room.event', (roomId: string, event: MatrixEvent) => {
        if (event.origin_server_ts < bot.ignoreBefore) return
        dispatchEvent(bot, roomId, event, recorder && ((session, normalized) => {
          const quote = (session.event.message as any)?.quote
          recorder.record({
            ts: Date.now(),
            dir: 'in',
            roomId,
            eventId: normalized.event_id,
            type: normalized.type,
            sender: normalized.sender,
            originServerTs: normalized.origin_server_ts,
            session: {
              type: session.type,
              content: session.content,
              messageId: session.messageId,
              isDirect: session.isDirect,
              userId: session.userId,
              quote: quote ? { id: quote.id, userId: quote.user?.id, content: quote.content } : undefined,
            },
            raw: normalized,
          })
        })).catch((error) => {
          bot.logger.warn('failed to dispatch %s in %s: %s', event.type, roomId, error)
          recorder?.record({ ts: Date.now(), dir: 'in', roomId, type: event.type, sender: event.sender, error: String(error), raw: event })
        })
      })

      client.on('room.invite', (roomId: string, event: MatrixEvent<RoomMemberContent>) => {
        bot.acceptInvite(roomId, event as MatrixEvent<RoomMemberContent>)
      })

      client.on('room.join', (roomId: string, event: MatrixEvent) => {
        // 新房间要补发 MSC4391 的命令描述
        void bot.publishCommandDescriptions(roomId)
        const session = bot.session()
        session.type = 'guild-added'
        session.guildId = roomId
        session.channelId = roomId
        session.userId = event.sender
        session.timestamp = event.origin_server_ts
        session.setInternal('matrix', event)
        bot.dispatch(session)
      })

      client.on('room.leave', (roomId: string, event: MatrixEvent) => {
        const session = bot.session()
        session.type = 'guild-deleted'
        session.guildId = roomId
        session.channelId = roomId
        session.userId = event.sender
        session.timestamp = event.origin_server_ts
        session.setInternal('matrix', event)
        bot.dispatch(session)
      })

      await client.start()
      bot.logger.info('syncing as %c', bot.userId)

      // 增量 sync 不会重发停机期间的邀请，启动后补一次
      try {
        for (const invite of await bot.connection.pendingInvites()) {
          bot.acceptInvite(invite.roomId, invite.event as MatrixEvent<RoomMemberContent>)
        }
      } catch (error) {
        bot.logger.warn('failed to fetch pending invites: %s', error)
      }
    })
  }

  async disconnect(bot: MatrixBot<C>) {
    bot.connection.client.stop()
  }
}
