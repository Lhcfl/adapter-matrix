import {
  MatrixClient,
  MatrixError,
  MemoryStorageProvider,
  SimpleFsStorageProvider,
  type IStorageProvider,
} from '@vector-im/matrix-bot-sdk'
import { Time } from '@satorijs/core'
import type { MessageRecorder } from './debug.ts'
import type { Logger } from '@satorijs/core'

import type {
  MatrixEvent,
  MediaUrlInfo,
  PowerLevels,
  Profile,
  RelatesTo,
  RoomMemberContent,
  RoomMessageContent,
} from './types.ts'

export interface OutgoingMessage {
  body: string
  html?: string
  mentions?: string[]
  mentionRoom?: boolean
  /** 以 `m.in_reply_to` 形式回复的事件 id */
  replyTo?: string
  /** 以 `m.replace` 形式编辑的事件 id */
  replaceOf?: string
  notice?: boolean
}

export interface OutgoingMedia {
  data: Uint8Array
  type: string
  filename?: string
  /** m.image / m.video / m.audio / m.file */
  msgtype: string
  body?: string
  replyTo?: string
}

export interface RoomMessageQuery {
  from?: string
  dir?: 'b' | 'f'
  limit?: number
}

const MEDIA_PATH = '/_matrix/media/v3/download'

export function parseMxc(url?: string): MediaUrlInfo | undefined {
  if (!url?.startsWith('mxc://')) return
  const rest = url.slice('mxc://'.length)
  const index = rest.indexOf('/')
  if (index === -1) return
  return { server: rest.slice(0, index), mediaId: rest.slice(index + 1) }
}

/**
 * Matrix 客户端薄封装：统一错误重试、媒体 URL、消息内容构造。
 * 这一层不依赖 Satori，方便单独测试。
 */
export class MatrixConnection {
  readonly client: MatrixClient
  readonly homeserverUrl: string
  private readonly logger: Logger
  /** 调试用：设置后把发出的消息也记到 JSONL */
  recorder?: MessageRecorder

  constructor(client: MatrixClient, homeserverUrl: string, logger: Logger) {
    this.client = client
    this.homeserverUrl = homeserverUrl
    this.logger = logger
  }

  static createClient(homeserverUrl: string, accessToken: string, dataDir?: string): MatrixClient {
    const storage: IStorageProvider = dataDir
      ? new SimpleFsStorageProvider(`${dataDir.replace(/\/+$/, '')}/storage.json`)
      : new MemoryStorageProvider()
    return new MatrixClient(homeserverUrl, accessToken, storage)
  }

  /** Matrix 的 429 / 5xx 很常见，统一退避重试。 */
  async retry<T>(action: string, fn: () => Promise<T>, times = 4): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn()
      } catch (error) {
        if (!(error instanceof MatrixError)) throw error
        const retryable = error.statusCode === 429 || error.statusCode >= 500
        if (!retryable || attempt >= times) throw error
        const delay = error.retryAfterMs ?? Math.min(Time.second * 2 ** attempt, Time.second * 8)
        this.logger.debug('%s: %s (%d), retry in %dms', action, error.errcode, error.statusCode, delay)
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }

  // #region 账号

  get userId(): Promise<string> {
    return this.client.getUserId()
  }

  async getProfile(userId: string): Promise<Profile> {
    try {
      return await this.retry('getProfile', () => this.client.getUserProfile(userId))
    } catch (error) {
      this.logger.debug('failed to fetch profile of %s: %s', userId, error)
      return {}
    }
  }

  // #endregion

  // #region 媒体

  mediaUrl(mxc?: string): string | undefined {
    const info = parseMxc(mxc)
    if (!info) return mxc
    return `${this.homeserverUrl}${MEDIA_PATH}/${encodeURIComponent(info.server)}/${encodeURIComponent(info.mediaId)}`
  }

  async upload(media: OutgoingMedia): Promise<string> {
    return this.retry('upload', () =>
      this.client.uploadContent(Buffer.from(media.data), media.type, media.filename),
    )
  }

  async download(mxc: string): Promise<{ data: Buffer; type: string }> {
    const response = await this.retry('download', () =>
      this.client.doRequest('GET', `/_matrix/client/v1/media/download/${mxc.slice(6)}`, null, null, undefined, true),
    ) as any
    return { data: Buffer.from(response.body), type: response.headers?.['content-type'] ?? 'application/octet-stream' }
  }

  // #endregion

  // #region 发送

  async sendMessage(roomId: string, message: OutgoingMessage): Promise<string> {
    const content = this.buildTextContent(message)
    const eventId = await this.retry('sendMessage', () =>
      this.client.sendEvent(roomId, 'm.room.message', content),
    )
    this.recorder?.record({
      ts: Date.now(), dir: 'out', roomId, eventId, type: 'm.room.message', raw: content,
    })
    return eventId
  }

  async sendMedia(roomId: string, media: OutgoingMedia): Promise<string> {
    const mxc = await this.upload(media)
    const content: RoomMessageContent = {
      msgtype: media.msgtype,
      body: media.body || media.filename || media.msgtype,
      url: mxc,
      filename: media.filename,
      info: { mimetype: media.type, size: media.data.byteLength },
    }
    if (media.replyTo) content['m.relates_to'] = { 'm.in_reply_to': { event_id: media.replyTo } }
    return this.retry('sendMedia', () =>
      this.client.sendEvent(roomId, 'm.room.message', content),
    )
  }

  async redact(roomId: string, eventId: string, reason?: string): Promise<string> {
    return this.retry('redact', () => this.client.redactEvent(roomId, eventId, reason))
  }

  async react(roomId: string, eventId: string, key: string): Promise<string> {
    return this.retry('react', () =>
      this.client.sendEvent(roomId, 'm.reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key },
      } satisfies Record<string, unknown>),
    )
  }

  /** Matrix 没有「取消表态」接口，只能撤回自己那条 m.reaction。 */
  async unreact(roomId: string, eventId: string, key: string): Promise<void> {
    const self = await this.userId
    const response = await this.retry('relations', () =>
      this.client.getRelationsForEvent(roomId, eventId, 'm.annotation', 'm.reaction'),
    ) as unknown as { chunk?: any[] }
    for (const event of response.chunk ?? []) {
      if (event.sender !== self) continue
      if (event.content?.['m.relates_to']?.key !== key) continue
      await this.redact(roomId, event.event_id)
    }
  }

  async typing(roomId: string, typing: boolean): Promise<void> {
    await this.retry('typing', () => this.client.setTyping(roomId, typing, Time.second * 30))
  }

  // #endregion

  // #region 房间

  async joinedRooms(): Promise<string[]> {
    return this.retry('joinedRooms', () => this.client.getJoinedRooms())
  }

  /**
   * 拉取当前待处理的邀请。
   *
   * 增量 sync 只会投递「上次 sync 之后新出现」的邀请，bot 停机期间收到的邀请
   * 不会重发，必须靠一次不带 since 的全量 sync 才能拿到。所以启动时要主动补一次。
   */
  async pendingInvites(): Promise<{ roomId: string; event: MatrixEvent<any> }[]> {
    const response: any = await this.retry('pendingInvites', () =>
      this.client.doRequest('GET', '/_matrix/client/v3/sync', {
        timeout: 0,
        filter: JSON.stringify({ room: { timeline: { limit: 0 }, state: { limit: 0 } } }),
      }),
    )
    const self = await this.userId
    const result: { roomId: string; event: MatrixEvent<any> }[] = []
    for (const [roomId, room] of Object.entries<any>(response?.rooms?.invite ?? {})) {
      const event = (room?.invite_state?.events ?? []).find((e: any) =>
        e.type === 'm.room.member' && e.state_key === self && e.content?.membership === 'invite',
      )
      if (event) result.push({ roomId, event: { ...event, room_id: roomId } })
    }
    return result
  }

  async state(roomId: string) {
    return this.retry('state', () => this.client.getRoomState(roomId))
  }

  async stateEvent(roomId: string, type: string, stateKey = ''): Promise<any> {
    try {
      return await this.retry('stateEvent', () => this.client.getRoomStateEvent(roomId, type, stateKey))
    } catch (error) {
      if (error instanceof MatrixError && error.statusCode === 404) return undefined
      throw error
    }
  }

  /** 发送房间状态事件（MSC4391 的命令描述就是状态事件） */
  async sendStateEvent(roomId: string, type: string, stateKey: string, content: Record<string, unknown>): Promise<string> {
    return this.retry('sendStateEvent', () =>
      this.client.sendStateEvent(roomId, type, stateKey, content),
    )
  }

  async powerLevels(roomId: string): Promise<PowerLevels> {
    return (await this.stateEvent(roomId, 'm.room.power_levels')) ?? {}
  }

  async members(roomId: string): Promise<Record<string, RoomMemberContent>> {
    const state = await this.state(roomId)
    const result: Record<string, RoomMemberContent> = {}
    for (const event of state as any[]) {
      if (event.type !== 'm.room.member') continue
      result[event.state_key] = event.content
    }
    return result
  }

  /**
   * 取单条事件。`getEvent()` 返回的是 RoomEvent 类实例（只有 eventId/timestamp 这类
   * getter，没有 event_id/origin_server_ts），解码器要的是 raw 结构，所以这里拆开。
   */
  async event(roomId: string, eventId: string) {
    const event = await this.retry('event', () => this.client.getEvent(roomId, eventId))
    return (event as any).raw ?? event
  }

  async messages(roomId: string, query: RoomMessageQuery = {}) {
    const limit = Math.min(query.limit ?? 30, 100)
    return this.retry('messages', () =>
      this.client.doRequest('GET', `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages`, {
        from: query.from,
        dir: query.dir ?? 'b',
        limit,
      }) as Promise<{ chunk: any[]; start?: string; end?: string }>,
    )
  }

  async join(roomIdOrAlias: string, via?: string[]): Promise<string> {
    return this.retry('join', () => this.client.joinRoom(roomIdOrAlias, via))
  }

  async leave(roomId: string, reason?: string): Promise<void> {
    await this.retry('leave', () => this.client.leaveRoom(roomId, reason))
  }

  async invite(roomId: string, userId: string): Promise<void> {
    await this.retry('invite', () => this.client.inviteUser(userId, roomId))
  }

  async kick(roomId: string, userId: string, reason?: string): Promise<void> {
    await this.retry('kick', () => this.client.kickUser(userId, roomId, reason))
  }

  async ban(roomId: string, userId: string, reason?: string): Promise<void> {
    await this.retry('ban', () => this.client.banUser(userId, roomId, reason))
  }

  async unban(roomId: string, userId: string): Promise<void> {
    await this.retry('unban', () => this.client.unbanUser(userId, roomId))
  }

  async createDm(userId: string): Promise<string> {
    return this.retry('createDm', () => this.client.dms.getOrCreateDm(userId))
  }

  isDirect(roomId: string): boolean {
    return this.client.dms.isDm(roomId)
  }

  // #endregion

  private buildTextContent(message: OutgoingMessage): RoomMessageContent {
    const msgtype = message.notice ? 'm.notice' : 'm.text'
    const content: RoomMessageContent = { msgtype, body: message.body }

    if (message.html) {
      content.format = 'org.matrix.custom.html'
      content.formatted_body = message.html
    }
    if (message.mentions?.length || message.mentionRoom) {
      content['m.mentions'] = {
        user_ids: message.mentions?.length ? message.mentions : undefined,
        room: message.mentionRoom || undefined,
      }
    }

    const relates: RelatesTo = {}
    if (message.replyTo) relates['m.in_reply_to'] = { event_id: message.replyTo }
    if (message.replaceOf) {
      relates.rel_type = 'm.replace'
      relates.event_id = message.replaceOf
      content['m.new_content'] = { ...content }
      content.body = `* ${message.body}`
    }
    if (Object.keys(relates).length) content['m.relates_to'] = relates
    return content
  }
}
