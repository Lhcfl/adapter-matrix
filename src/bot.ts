import { Bot, type Context, h, MessageEncoder, type segment, type Universal } from '@satorijs/core'

import { MatrixAdapter } from './adapter.ts'
import type {
  MatrixEvent,
  MemberSnapshot,
  OutboundPlan,
  RawRoomMessageEvent,
  RoomMemberContent,
  RoomMessageContent,
  RoomSnapshot,
} from './client/events.ts'
import { MatrixService } from './client/index.ts'
import { emptyRoomSnapshot, powerLevelOf } from './client/rooms.ts'
import type { MatrixConfig } from './config.ts'
import { MatrixConfigSchema } from './config.ts'
import {
  COMMAND_DESCRIPTION_EVENT,
  type CommandDescriptionContent,
  commandStateKey,
  encodeCommandDescription,
} from './translation/commands.ts'
import { DM_GUILD_ID } from './translation/constants.ts'
import {
  buildChannel,
  buildDmGuild,
  buildGuild,
  buildMember,
  buildUser,
  type EntityContext,
} from './translation/entities.ts'
import { buildFallbackQuote, buildQuotedMessage, type InboundDraft, translateEvent } from './translation/inbound.ts'
import { planMessage } from './translation/outbound.ts'

export class MatrixMessageEncoder<C extends Context = Context> extends MessageEncoder<C, MatrixBot<C>> {
  private elements: segment[] = []

  async visit(element: segment) {
    this.elements.push(element)
  }

  async flush() {
    const elements = this.elements
    this.elements = []
    let plan: OutboundPlan
    try {
      plan = planMessage(elements)
    } catch (error) {
      this.errors.push(error as Error)
      return
    }

    try {
      const result = await this.bot.service.sendPlan(this.channelId, plan)
      for (const error of result.errors) this.errors.push(error)
      const contents: string[] = []
      if (plan.text) contents.push(plan.text.body)
      for (const media of plan.media) contents.push(`<${media.msgtype.slice(2)}/>`)
      result.ids.forEach((id, index) => {
        this.results.push({ id, content: contents[index] ?? '' })
      })
    } catch (error) {
      this.errors.push(error as Error)
    }
  }
}

export class MatrixBot<C extends Context = Context> extends Bot<C, MatrixConfig> {
  // MatrixBot 比基类多出字段，构造签名逆变检查过不去，只能显式收窄
  static MessageEncoder = MatrixMessageEncoder as unknown as typeof Bot.MessageEncoder
  static Config = MatrixConfigSchema
  static inject = ['http']

  service!: MatrixService
  /** 早于该时间戳的事件一律忽略，避免重启后回放历史消息 */
  ignoreBefore = 0
  /** MSC4391 命令描述：state_key -> content */
  private commandDescriptions = new Map<string, CommandDescriptionContent>()
  /** 已发布过的内容，避免每个房间重复发同样的状态事件 */
  private publishedDescriptions = new Map<string, Map<string, string>>()
  /** 待处理邀请的发送者与是否直接对话；用于接受邀请后登记 m.direct */
  private pendingInvites = new Map<string, { sender: string; isDirect: boolean }>()
  private mediaRouteDispose?: () => boolean

  constructor(ctx: C, config: MatrixConfig) {
    super(ctx, config, 'matrix')
    ctx.plugin(MatrixAdapter, this)
  }

  async initialize(callback: (bot: this) => Promise<void>) {
    this.service = await MatrixService.create({
      homeserverUrl: this.config.homeserverUrl,
      auth: {
        ...(this.config.accessToken !== undefined ? { accessToken: this.config.accessToken } : {}),
        ...(this.config.userId !== undefined ? { userId: this.config.userId } : {}),
        ...(this.config.password !== undefined ? { password: this.config.password } : {}),
        ...(this.config.recoveryKey !== undefined ? { recoveryKey: this.config.recoveryKey } : {}),
        ...(this.config.dataDir !== undefined ? { dataDir: this.config.dataDir } : {}),
      },
      logger: this.logger,
      loadResource: async (src) => {
        if (src.startsWith('mxc://')) {
          const { data, type } = await this.service.download(src)
          return { data, ...(type ? { type } : {}) }
        }
        const result = await this.ctx.http.file(src)
        const data = result.data instanceof Uint8Array ? result.data : new Uint8Array(result.data as ArrayBuffer)
        return {
          data,
          ...(result.type ? { type: result.type } : {}),
          ...(result.filename ? { filename: result.filename } : {}),
        }
      },
    })
    // 先占位 user id，让内部媒体代理 URL 在生成头像地址前拿得到 selfId
    this.user = { id: this.service.userId, name: this.service.userId } as Universal.User
    this.setupMediaRoute()
    const profile = await this.service.getProfile(this.service.userId)
    this.user = buildUser(this.service.userId, profile, this.entities())
    await callback(this)
    this.ignoreBefore = this.service.sync.getIgnoreBefore()
    this.logger.debug('connected to %s', this.userId)
    this.online()
  }

  private setupMediaRoute(): void {
    if (this.mediaRouteDispose) return
    this.mediaRouteDispose = this.defineInternalRoute('/media', async ({ method, query }) => {
      if (method.toUpperCase() !== 'GET') return { status: 405 }
      const mxc = query.get('mxc')
      if (!mxc?.startsWith('mxc://')) return { status: 400 }
      try {
        const { data, type } = await this.service.download(mxc)
        const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
        return { status: 200, body, headers: new Headers({ 'content-type': type }) }
      } catch (error) {
        this.logger.warn('failed to proxy media %s: %s', mxc, (error as Error)?.message ?? error)
        return { status: 502 }
      }
    })
    this.service.setMediaProxyBuilder((mxc) => this.getInternalUrl('/media', { mxc }))
  }

  disposeMediaRoute(): void {
    this.mediaRouteDispose?.()
    this.mediaRouteDispose = undefined
    this.service?.setMediaProxyBuilder(undefined)
  }

  isBotUser(userId: string): boolean {
    return this.ctx.bots.some((other) => other.userId === userId || other.selfId === userId)
  }

  entities(powerLevel?: number): EntityContext {
    return {
      resolveMediaUrl: (mxc) => this.service.mediaUrl(mxc),
      isBot: (userId) => this.isBotUser(userId),
      ...(powerLevel !== undefined ? { powerLevel } : {}),
    }
  }

  async getLogin(): Promise<Universal.Login> {
    if (!this.service) throw new Error('Matrix bot is not initialized')
    const profile = await this.service.getProfile(this.service.userId)
    this.user = buildUser(this.service.userId, profile, this.entities())
    return this.toJSON()
  }

  // #region 消息

  async roomSnapshotOrFallback(roomId: string): Promise<RoomSnapshot> {
    try {
      return await this.service.getRoomSnapshot(roomId)
    } catch (error) {
      this.logger.debug('failed to fetch room state for %s: %s', roomId, (error as Error)?.message ?? error)
      return emptyRoomSnapshot(roomId, this.service.isDirect(roomId))
    }
  }

  async memberOrUndefined(roomId: string, userId: string): Promise<MemberSnapshot | undefined> {
    try {
      return await this.service.getMember(roomId, userId)
    } catch (error) {
      this.logger.debug('failed to fetch member %s in %s: %s', userId, roomId, (error as Error)?.message ?? error)
      return undefined
    }
  }

  private async resolveQuote(roomId: string, content: RoomMessageContent): Promise<Universal.Message | undefined> {
    const lookup = await this.service.lookupQuote(roomId, content)
    if (!lookup) return undefined
    if (lookup.event) {
      const member = await this.memberOrUndefined(roomId, lookup.event.sender)
      const quoted = buildQuotedMessage(lookup.event as RawRoomMessageEvent, {
        mediaUrl: (mxc) => this.service.mediaUrl(mxc),
        isBot: (userId) => this.isBotUser(userId),
        ...(member ? { member } : {}),
      })
      if (quoted) return quoted
    }
    return buildFallbackQuote(lookup.eventId, lookup.fallbackUserId)
  }

  private async decodeEventMessage(
    roomId: string,
    event: MatrixEvent<any>,
    withQuote: boolean,
  ): Promise<Universal.Message | undefined> {
    if (event.type !== 'm.room.message') return undefined
    const member = await this.memberOrUndefined(roomId, event.sender)
    const message = buildQuotedMessage(event as RawRoomMessageEvent, {
      mediaUrl: (mxc) => this.service.mediaUrl(mxc),
      isBot: (userId) => this.isBotUser(userId),
      ...(member ? { member } : {}),
    })
    if (!message) return undefined
    if (withQuote) {
      const content = event.content as RoomMessageContent
      if (content?.['m.relates_to']?.['m.in_reply_to']?.event_id) {
        message.quote = await this.resolveQuote(roomId, content)
      }
    }
    return message
  }

  async translateRoomEvent(roomId: string, event: MatrixEvent<any>): Promise<InboundDraft | undefined> {
    if (event.type === 'm.room.encrypted') {
      this.logger.debug('ignoring encrypted event in %s (E2EE chat not supported)', roomId)
      return undefined
    }
    const room = await this.roomSnapshotOrFallback(roomId)
    const isDirect = this.service.isDirect(roomId)
    const senderMember = await this.memberOrUndefined(roomId, event.sender)
    let targetMember: MemberSnapshot | undefined
    if (event.type === 'm.room.member' && event.state_key) {
      targetMember = await this.memberOrUndefined(roomId, event.state_key)
    }
    let quoted: Universal.Message | undefined
    if (event.type === 'm.room.message' && !room.isSpace) {
      const content = event.content as RoomMessageContent
      if (content?.['m.relates_to']?.['m.in_reply_to']?.event_id) {
        quoted = await this.resolveQuote(roomId, content)
      }
    }
    return translateEvent({
      selfUserId: this.service.userId,
      roomId,
      event,
      room,
      ...(senderMember ? { senderMember } : {}),
      ...(targetMember ? { targetMember } : {}),
      isDirect,
      mediaUrl: (mxc) => this.service.mediaUrl(mxc),
      isBot: (userId) => this.isBotUser(userId),
      ...(quoted ? { quoted } : {}),
    })
  }

  async getMessage(channelId: string, messageId: string): Promise<Universal.Message> {
    const event = await this.service.fetchEvent(channelId, messageId)
    const message = await this.decodeEventMessage(channelId, event, true)
    if (!message) throw new Error(`unsupported message: ${messageId}`)
    return message
  }

  async getMessageList(
    channelId: string,
    next?: string,
    direction: Universal.Direction = 'before',
    limit?: number,
    order: Universal.Order = 'asc',
  ) {
    const dir = direction === 'after' ? 'f' : 'b'
    const response = await this.service.messages(channelId, { from: next, dir, limit })
    // 注意 filter 必须在 await 之后：.map() 返回 Promise，全是 truthy，先 filter 等于没过滤
    const decoded = await Promise.all(response.chunk.map((event) => this.decodeEventMessage(channelId, event, false)))
    const data = decoded.filter((message): message is Universal.Message => Boolean(message))
    // 服务器 chunk 与 dir 同序：dir=b 最新在前，dir=f 最旧在前；输出按 order 排
    const needReverse = order === 'asc' ? dir === 'b' : dir === 'f'
    if (needReverse) data.reverse()
    return { data, prev: response.start, next: response.end }
  }

  private async sendPlanOrThrow(plan: OutboundPlan, channelId: string): Promise<string[]> {
    const result = await this.service.sendPlan(channelId, plan)
    if (result.errors.length) {
      throw result.errors.length === 1 ? result.errors[0] : new AggregateError(result.errors)
    }
    return result.ids
  }

  async editMessage(channelId: string, messageId: string, content: h.Fragment) {
    const plan = planMessage(h.normalize(content), { editOf: messageId })
    await this.sendPlanOrThrow(plan, channelId)
  }

  async deleteMessage(channelId: string, messageId: string) {
    await this.service.redact(channelId, messageId)
  }

  async createReaction(channelId: string, messageId: string, emojiId: string) {
    await this.service.react(channelId, messageId, emojiId)
  }

  async deleteReaction(channelId: string, messageId: string, emojiId: string) {
    await this.service.unreact(channelId, messageId, emojiId)
  }

  async createUpload(...uploads: Universal.Upload[]): Promise<string[]> {
    return Promise.all(
      uploads.map(async (upload) => {
        const data = upload.data instanceof Uint8Array ? upload.data : new Uint8Array(upload.data as ArrayBuffer)
        const mxc = await this.service.upload(data, upload.type || 'application/octet-stream', upload.filename)
        // 返回 Satori 可用的内部代理地址；直接用 mxc:// 时 ctx.http.file 取不到
        return this.service.mediaUrl(mxc) ?? mxc
      }),
    )
  }

  // #endregion

  // #region 用户与房间

  async getUser(userId: string): Promise<Universal.User> {
    const profile = await this.service.getProfile(userId)
    return buildUser(userId, profile, this.entities())
  }

  async getFriendList(): Promise<Universal.List<Universal.Friend>> {
    const data: Universal.Friend[] = []
    const seen = new Set<string>()
    const joined = new Set(await this.service.refreshJoinedRoomIds())
    for (const roomId of this.service.getDirectRoomIds()) {
      if (!joined.has(roomId)) continue
      let members: MemberSnapshot[]
      try {
        members = await this.service.getMembers(roomId)
      } catch {
        continue
      }
      for (const member of members) {
        if (member.userId === this.service.userId || member.membership !== 'join') continue
        if (seen.has(member.userId)) continue
        seen.add(member.userId)
        data.push({
          user: buildUser(
            member.userId,
            {
              ...(member.displayname ? { displayname: member.displayname } : {}),
              ...(member.avatarUrl ? { avatar_url: member.avatarUrl } : {}),
            },
            this.entities(),
          ),
          ...(member.displayname ? { nick: member.displayname } : {}),
        })
      }
    }
    return { data }
  }

  async getGuild(guildId: string): Promise<Universal.Guild> {
    if (guildId === DM_GUILD_ID) return buildDmGuild()
    const room = await this.roomSnapshotOrFallback(guildId)
    return buildGuild(room, this.entities())
  }

  async getGuildList(): Promise<Universal.List<Universal.Guild>> {
    const joined = await this.service.refreshJoinedRoomIds()
    const roomIds = joined.filter((roomId) => !this.service.isDirect(roomId))
    const data = await Promise.all(
      roomIds.map(async (roomId) => buildGuild(await this.roomSnapshotOrFallback(roomId), this.entities())),
    )
    data.push(buildDmGuild())
    return { data }
  }

  async getChannel(channelId: string): Promise<Universal.Channel> {
    if (channelId === DM_GUILD_ID) throw new Error(`DM is a guild, not a channel: ${channelId}`)
    const room = await this.roomSnapshotOrFallback(channelId)
    return buildChannel(room, this.entities())
  }

  async getChannelList(guildId: string): Promise<Universal.List<Universal.Channel>> {
    if (guildId === DM_GUILD_ID) {
      const joined = await this.service.refreshJoinedRoomIds()
      const data: Universal.Channel[] = []
      for (const roomId of joined) {
        if (!this.service.isDirect(roomId)) continue
        const room = await this.roomSnapshotOrFallback(roomId)
        data.push(buildChannel({ ...room, isDirect: true }, this.entities()))
      }
      return { data }
    }
    const room = await this.roomSnapshotOrFallback(guildId)
    if (room.isSpace) {
      const joined = new Set(await this.service.refreshJoinedRoomIds())
      const data: Universal.Channel[] = []
      for (const child of room.spaceChildren) {
        if (!joined.has(child.roomId)) continue
        const childRoom = await this.roomSnapshotOrFallback(child.roomId)
        data.push(buildChannel({ ...childRoom, isDirect: false }, this.entities()))
      }
      return { data }
    }
    return { data: [buildChannel(room, this.entities())] }
  }

  async isSpace(roomId: string): Promise<boolean> {
    return this.service.isSpace(roomId)
  }

  async getSpaceChildren(roomId: string): Promise<{ roomId: string; content: Record<string, unknown> }[]> {
    const children = await this.service.getSpaceChildren(roomId)
    return children.map((child) => ({
      roomId: child.roomId,
      content: {
        ...(child.via.length ? { via: child.via } : {}),
        ...(child.order !== undefined ? { order: child.order } : {}),
        ...(child.suggested !== undefined ? { suggested: child.suggested } : {}),
      },
    }))
  }

  async getGuildMemberList(guildId: string): Promise<Universal.List<Universal.GuildMember>> {
    if (guildId === DM_GUILD_ID) {
      const data: Universal.GuildMember[] = []
      const seen = new Set<string>()
      const joined = new Set(await this.service.refreshJoinedRoomIds())
      for (const roomId of this.service.getDirectRoomIds()) {
        if (!joined.has(roomId)) continue
        let members: MemberSnapshot[]
        let levels = {}
        try {
          ;[members, levels] = await Promise.all([this.service.getMembers(roomId), this.service.getPowerLevels(roomId)])
        } catch {
          continue
        }
        for (const member of members) {
          if (member.membership !== 'join' || seen.has(member.userId)) continue
          seen.add(member.userId)
          data.push(buildMember(member, this.entities(powerLevelOf(levels, member.userId))))
        }
      }
      return { data }
    }
    const [members, levels] = await Promise.all([
      this.service.getMembers(guildId),
      this.service.getPowerLevels(guildId).catch(() => ({})),
    ])
    return {
      data: members
        .filter((member) => member.membership === 'join')
        .map((member) => buildMember(member, this.entities(powerLevelOf(levels, member.userId)))),
    }
  }

  async getGuildMember(guildId: string, userId: string): Promise<Universal.GuildMember> {
    if (guildId === DM_GUILD_ID) {
      const joined = new Set(await this.service.refreshJoinedRoomIds())
      for (const roomId of this.service.getDirectRoomIds()) {
        if (!joined.has(roomId)) continue
        const member = await this.service.getMember(roomId, userId).catch(() => undefined)
        if (member?.membership === 'join') return buildMember(member, this.entities())
      }
      throw new Error(`member not found: ${userId}`)
    }
    const [member, levels] = await Promise.all([
      this.service.getMember(guildId, userId),
      this.service.getPowerLevels(guildId).catch(() => ({})),
    ])
    if (!member) throw new Error(`member not found: ${userId}`)
    return buildMember(member, this.entities(powerLevelOf(levels, userId)))
  }

  async kickGuildMember(guildId: string, userId: string, permanent = false) {
    if (permanent) await this.service.ban(guildId, userId)
    else await this.service.kick(guildId, userId)
  }

  /** Matrix 没有临时静音，把对方权限压到 events_default 以下即可 */
  async muteGuildMember(guildId: string, userId: string) {
    await this.service.setPowerLevel(guildId, userId, -1)
  }

  // #endregion

  // #region 邀请与房间管理

  recordInvite(roomId: string, event: MatrixEvent<RoomMemberContent>): void {
    this.pendingInvites.set(roomId, {
      sender: event.sender,
      isDirect: Boolean(event.content?.is_direct),
    })
  }

  async acceptInvite(roomId: string): Promise<void> {
    const info = this.pendingInvites.get(roomId)
    await this.service.acceptInvite(roomId)
    this.pendingInvites.delete(roomId)
    if (info?.isDirect && info.sender) {
      await this.service.addDirectRoom(info.sender, roomId).catch((error) => {
        this.logger.warn('failed to mark %s as direct: %s', roomId, (error as Error)?.message ?? error)
      })
    }
  }

  async rejectInvite(roomId: string): Promise<void> {
    this.pendingInvites.delete(roomId)
    await this.service.declineInvite(roomId)
  }

  async handleGuildRequest(guildId: string, approve: boolean, _comment?: string) {
    if (approve) await this.acceptInvite(guildId)
    else await this.rejectInvite(guildId)
  }

  async createDirectChannel(userId: string): Promise<Universal.Channel> {
    const roomId = await this.service.createDm(userId)
    const room = await this.roomSnapshotOrFallback(roomId)
    return buildChannel({ ...room, isDirect: true }, this.entities())
  }

  // #region MSC4391 命令描述

  /** koishi / satori 在有指令变化时调用，把描述发布到所有已加入房间 */
  async updateCommands(commands: Universal.Command[]) {
    if (this.config.advertiseCommands === false) return
    const descriptions = new Map<string, CommandDescriptionContent>()
    for (const command of commands) {
      if (command.name.includes('.')) continue
      for (const description of encodeCommandDescription(command)) {
        descriptions.set(commandStateKey(description.command, this.service.userId), description)
      }
    }
    this.commandDescriptions = descriptions
    const targets = this.config.advertiseCommandsRooms?.length
      ? this.config.advertiseCommandsRooms
      : await this.service.refreshJoinedRoomIds()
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
    const levels = await this.service.getPowerLevels(roomId).catch(() => undefined)
    if (levels) {
      const required = levels.events?.[COMMAND_DESCRIPTION_EVENT] ?? levels.state_default ?? 50
      const mine = levels.users?.[this.service.userId] ?? levels.users_default ?? 0
      if (mine < required) {
        this.logger.debug('skip command descriptions in %s: power level %d < %d', roomId, mine, required)
        return
      }
    }

    for (const [stateKey, content] of this.commandDescriptions) {
      const serialized = JSON.stringify(content)
      if (published.get(stateKey) === serialized) continue
      try {
        await this.service.sendStateEvent(
          roomId,
          COMMAND_DESCRIPTION_EVENT,
          stateKey,
          content as unknown as Record<string, unknown>,
        )
        published.set(stateKey, serialized)
      } catch (error: any) {
        this.logger.debug(
          'failed to publish command description %s in %s: %s',
          content.command,
          roomId,
          error?.errcode ?? error,
        )
        // 通常是没权限，别为每个命令都打一遍
        break
      }
    }
  }

  // #endregion
}
