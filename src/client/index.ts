import { Method, Preset, type MatrixClient as SdkMatrixClient } from 'matrix-js-sdk'
import type { ImagePackImage, ImagePackRoomsContent, RoomImagePack } from '../msc/msc2545.ts'
import { type AuthResult, authenticate, type RawAuthInput, type ResolvedAuth, resolveAuth } from './auth.ts'
import { createSdkClient, normalizeHomeserverUrl } from './bootstrap.ts'
import { DirectMessages, type DirectTransport } from './dms.ts'
import { retry } from './errors.ts'
import {
  type CommandDescriptionContent,
  IMAGE_PACK_ROOMS,
  type MatrixEvent,
  type Profile,
  type RawRoomMessageEvent,
  type RoomMemberContent,
  type SyncEventHandlers,
  toRawEvent,
} from './events.ts'
import { ImagePackRooms, type ImagePackRoomsTransport } from './imagePackRooms.ts'
import type { LoggerLike } from './logger.ts'
import { MediaService } from './media.ts'
import { lookupQuote, type QuoteLookupResult } from './relations.ts'
import { RoomHandle } from './room.ts'
import { type RoomDataSource, RoomDirectory } from './rooms.ts'
import { type ResourceLoader, Sender, type SenderTransport } from './sender.ts'
import { Storage } from './storage.ts'
import { SyncService } from './sync.ts'
import {
  createRecoveryKeyCallbacks,
  initializeCryptoStore,
  type PersistentIndexedDB,
  verifyPasswordDevice,
} from './verification.ts'

export interface MatrixClientOptions {
  homeserverUrl: string
  auth: RawAuthInput
  logger?: LoggerLike
  loadResource?: ResourceLoader
  deviceDisplayName?: string
}

export interface MessageQuery {
  from?: string
  dir?: 'b' | 'f'
  limit?: number
}

export interface MessagePage {
  chunk: MatrixEvent<any>[]
  start?: string
  end?: string
}

function normalizeRawEvent(event: any, roomId: string): MatrixEvent<any> {
  const content = event?.content && typeof event.content === 'object' ? structuredClone(event.content) : {}
  const unsigned =
    event?.unsigned && typeof event.unsigned === 'object' ? structuredClone(event.unsigned) : event?.unsigned
  return {
    type: event?.type ?? '',
    event_id: event?.event_id ?? '',
    room_id: event?.room_id ?? roomId,
    sender: event?.sender ?? '',
    origin_server_ts: event?.origin_server_ts ?? 0,
    ...(event?.state_key !== undefined ? { state_key: event.state_key } : {}),
    content,
    ...(unsigned !== undefined ? { unsigned } : {}),
    ...(event?.redacts !== undefined ? { redacts: event.redacts } : {}),
  }
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { errcode?: string; httpStatus?: number; data?: { errcode?: string } }
  return record.errcode === 'M_NOT_FOUND' || record.data?.errcode === 'M_NOT_FOUND' || record.httpStatus === 404
}

/**
 * Matrix 客户端门面：连接生命周期、认证、状态查询和发送操作都在这里，
 * 向上不依赖 Satori；Bot/Adapter 只调用这里和 translation。
 */
export class MatrixClient {
  readonly client: SdkMatrixClient
  readonly userId: string
  readonly deviceId?: string
  private readonly auth: ResolvedAuth
  readonly storage: Storage
  readonly rooms: RoomDirectory
  readonly dms: DirectMessages
  readonly imagePackRooms: ImagePackRooms
  readonly media: MediaService
  readonly sender: Sender
  readonly sync: SyncService
  readonly cryptoRuntime?: PersistentIndexedDB
  private readonly logger?: LoggerLike
  private handlers: SyncEventHandlers = {}
  /** 待处理邀请：去重 + 元信息（谁邀请的 / 是否直接对话），唯一的接受/拒绝消费点 */
  private readonly invites = new Map<string, { sender: string; isDirect: boolean }>()
  /** bot 注册的 /media 内部路由句柄（bot 唯一状态容器的寄生处） */
  mediaRouteDispose?: () => boolean
  /** MSC4391 最新命令描述全量：state_key -> content */
  private commandDescriptions = new Map<string, CommandDescriptionContent>()
  /** 已发布过的内容序列化（roomId -> stateKey -> serialized），重复发布去重 */
  private publishedDescriptions = new Map<string, Map<string, string>>()
  private pendingRecoveryKey?: string

  private constructor(init: {
    client: SdkMatrixClient
    userId: string
    deviceId?: string
    auth: ResolvedAuth
    storage: Storage
    rooms: RoomDirectory
    dms: DirectMessages
    imagePackRooms: ImagePackRooms
    media: MediaService
    sender: Sender
    sync: SyncService
    cryptoRuntime?: PersistentIndexedDB
    logger?: LoggerLike
  }) {
    this.client = init.client
    this.userId = init.userId
    if (init.deviceId) this.deviceId = init.deviceId
    this.auth = init.auth
    this.storage = init.storage
    this.rooms = init.rooms
    this.dms = init.dms
    this.imagePackRooms = init.imagePackRooms
    this.media = init.media
    this.sender = init.sender
    this.sync = init.sync
    if (init.cryptoRuntime) this.cryptoRuntime = init.cryptoRuntime
    this.logger = init.logger
  }

  static async create(options: MatrixClientOptions): Promise<MatrixClient> {
    const logger = options.logger
    const homeserverUrl = normalizeHomeserverUrl(options.homeserverUrl)
    if (!homeserverUrl) throw new Error('homeserverUrl is required')
    const auth = resolveAuth(options.auth)
    const storage = new Storage(auth.dataDir, logger)

    const authenticated: AuthResult<SdkMatrixClient> = await authenticate(auth, {
      createClient: (clientOptions) =>
        createSdkClient({
          homeserverUrl,
          logger,
          ...clientOptions,
        }) as unknown as SdkMatrixClient,
      storage,
      logger,
      makeCryptoCallbacks: createRecoveryKeyCallbacks,
      ...(options.deviceDisplayName ? { deviceDisplayName: options.deviceDisplayName } : {}),
    })
    const client = authenticated.client
    const userId = authenticated.userId
    const deviceId = authenticated.deviceId ?? client.getDeviceId() ?? undefined

    let cryptoRuntime: PersistentIndexedDB | undefined
    if (auth.mode === 'password') {
      cryptoRuntime = await initializeCryptoStore(client, {
        dataDir: auth.dataDir,
        logger,
      })
    }

    const dataSource: RoomDataSource = {
      fetchJoinedRoomIds: async () => {
        const response = await retry('joinedRooms', () => client.getJoinedRooms(), { logger })
        return response.joined_rooms
      },
      fetchRoomState: async (roomId) => {
        const events = await retry('roomState', () => client.roomState(roomId), { logger })
        return (events as any[]).map((event) => normalizeRawEvent(event, roomId))
      },
    }

    let dms: DirectMessages | undefined
    const rooms = new RoomDirectory(dataSource, {
      isDirect: (roomId) => dms?.isDirect(roomId) ?? false,
      logger,
    })

    const directTransport: DirectTransport = {
      loadContent: async (targetUserId) => {
        try {
          return await retry(
            'directRooms',
            () =>
              (client.http as any).authedRequest(
                Method.Get,
                `/user/${encodeURIComponent(targetUserId)}/account_data/m.direct`,
              ),
            { logger },
          )
        } catch (error) {
          if (isNotFound(error)) return {}
          throw error
        }
      },
      saveContent: async (targetUserId, content) => {
        await retry(
          'setDirectRooms',
          () =>
            (client.http as any).authedRequest(
              Method.Put,
              `/user/${encodeURIComponent(targetUserId)}/account_data/m.direct`,
              undefined,
              content,
            ),
          { logger },
        )
      },
      getMembership: async (roomId, targetUserId): Promise<RoomMemberContent['membership'] | undefined> => {
        try {
          const content = await retry(
            'memberState',
            () => client.getStateEvent(roomId, 'm.room.member', targetUserId),
            { logger },
          )
          const membership = (content as any)?.membership
          return typeof membership === 'string' ? (membership as RoomMemberContent['membership']) : undefined
        } catch (error) {
          if (isNotFound(error)) return undefined
          throw error
        }
      },
      createRoom: async (targetUserId) => {
        const response = await retry(
          'createDm',
          () =>
            client.createRoom({
              invite: [targetUserId],
              is_direct: true,
              preset: Preset.TrustedPrivateChat,
            }),
          { logger },
        )
        rooms.markJoined(response.room_id)
        return response.room_id
      },
    }
    dms = new DirectMessages(userId, directTransport, logger)

    const imagePackRoomsTransport: ImagePackRoomsTransport = {
      loadContent: async (targetUserId) => {
        try {
          return await retry(
            'imagePackRooms',
            () =>
              (client.http as any).authedRequest(
                Method.Get,
                `/user/${encodeURIComponent(targetUserId)}/account_data/${IMAGE_PACK_ROOMS}`,
              ),
            { logger },
          )
        } catch (error) {
          if (isNotFound(error)) return {}
          throw error
        }
      },
      saveContent: async (targetUserId, content: ImagePackRoomsContent) => {
        await retry(
          'setImagePackRooms',
          () =>
            (client.http as any).authedRequest(
              Method.Put,
              `/user/${encodeURIComponent(targetUserId)}/account_data/${IMAGE_PACK_ROOMS}`,
              undefined,
              content,
            ),
          { logger },
        )
      },
    }
    const imagePackRooms = new ImagePackRooms(userId, imagePackRoomsTransport, logger)

    const media = new MediaService(client as any, { logger })

    const senderTransport: SenderTransport = {
      upload: (data, type, filename) => media.upload(data, type, filename),
      sendEvent: async (roomId, eventType, content, txnId) => {
        const response = await retry(
          'sendEvent',
          () => client.sendEvent(roomId, eventType as any, content as any, txnId),
          { logger },
        )
        return response.event_id
      },
      redact: async (roomId, eventId, reason, txnId) => {
        const response = await retry(
          'redact',
          () => client.redactEvent(roomId, eventId, txnId, reason ? { reason } : undefined),
          { logger },
        )
        return response.event_id
      },
      fetchRelations: async (roomId, eventId, relType, eventType) => {
        const response = await retry('relations', () => client.relations(roomId, eventId, relType, eventType), {
          logger,
        })
        return (response.events ?? []).map((event) => toRawEvent(event, roomId))
      },
    }
    const sender = new Sender(senderTransport, {
      selfUserId: userId,
      logger,
      ...(options.loadResource ? { loadResource: options.loadResource } : {}),
    })

    const sync = new SyncService({ client, storage, logger })

    const service = new MatrixClient({
      client,
      userId,
      ...(deviceId ? { deviceId } : {}),
      auth,
      storage,
      rooms,
      dms,
      imagePackRooms,
      media,
      sender,
      sync,
      ...(cryptoRuntime ? { cryptoRuntime } : {}),
      logger,
    })
    if (auth.mode === 'password') service.pendingRecoveryKey = auth.recoveryKey
    return service
  }

  start(handlers: SyncEventHandlers): Promise<void> {
    this.handlers = handlers
    return this.startInternal()
  }

  private async startInternal(): Promise<void> {
    await Promise.all([this.dms.load(), this.imagePackRooms.load()])
    await this.rooms.loadJoinedRoomIds()
    const initialJoined = this.rooms.getJoinedRoomIds()

    // 密码模式的设备验证要等首次 sync 完成：SDK 在 sync 完成后才会上传设备密钥并拉取账号数据。
    // 验证通过前先用门闩挡住事件回调，失败时直接让启动失败，不派发任何未验证会话。
    let releaseReady!: () => void
    const ready = new Promise<void>((resolve) => {
      releaseReady = resolve
    })
    let startupFailed = false
    const waitReady = async () => {
      await ready
      return !startupFailed
    }

    const composite: SyncEventHandlers = {
      onTimeline: async (roomId, event) => {
        if (!(await waitReady())) return
        await this.handlers.onTimeline?.(roomId, event)
      },
      onState: async (roomId, event, live) => {
        this.rooms.applyStateEvent(roomId, event)
        if (!live) return
        if (!(await waitReady())) return
        await this.handlers.onState?.(roomId, event, live)
      },
      onInvite: async (roomId, event) => {
        if (!(await waitReady())) return
        await this.handleInvite(roomId, event)
      },
      onMyMembership: async (payload) => {
        if (payload.membership === 'join') this.rooms.markJoined(payload.roomId)
        else if (payload.membership === 'leave' || payload.membership === 'ban') this.rooms.markLeft(payload.roomId)
        if (!(await waitReady())) return
        await this.handlers.onMyMembership?.(payload)
      },
      onAccountData: (type, content) => {
        if (type === 'm.direct') this.dms.update(content)
        if (type === IMAGE_PACK_ROOMS) this.imagePackRooms.update(content)
        this.handlers.onAccountData?.(type, content)
      },
      onSync: (state, nextSyncToken) => this.handlers.onSync?.(state, nextSyncToken),
      onTimelineReset: (roomId) => {
        this.rooms.invalidate(roomId)
        this.handlers.onTimelineReset?.(roomId)
      },
    }

    try {
      await this.sync.start(composite, initialJoined)
      if (this.auth.mode === 'password') {
        await this.sync.waitForSync()
        // 先让 SDK 把本轮 sync 产生的 outgoing requests（尤其是设备密钥上传）处理完，
        // 否则交叉签名签名可能对应服务端还没收到的设备密钥。
        try {
          const crypto = this.client.getCrypto() as any
          await crypto?.outgoingRequestsManager?.doProcessOutgoingRequests?.()
        } catch (error) {
          throw new Error('failed to upload device keys before verification', { cause: error })
        }
        const recoveryKey = this.pendingRecoveryKey
        this.pendingRecoveryKey = undefined
        if (!recoveryKey) throw new Error('missing recovery key for device verification')
        await verifyPasswordDevice(this.client, { recoveryKey, logger: this.logger })
        // 验证过程会导入交叉签名私钥/上传签名，立刻落盘避免进程异常退出丢状态
        await this.cryptoRuntime?.flush()
      }
    } catch (error) {
      startupFailed = true
      releaseReady()
      this.sync.stop()
      await this.storage.flush().catch(() => {})
      await this.cryptoRuntime?.flush().catch(() => {})
      throw error
    }
    releaseReady()

    try {
      for (const invite of await this.sync.fetchPendingInvites(this.rooms.getJoinedRoomIds())) {
        await this.handleInvite(invite.roomId, invite.event)
      }
    } catch (error) {
      this.logger?.warn?.('failed to fetch pending invites: %s', (error as Error)?.message ?? error)
    }
  }

  private async handleInvite(roomId: string, event: MatrixEvent<RoomMemberContent>): Promise<void> {
    if (this.invites.has(roomId)) return
    this.invites.set(roomId, { sender: event.sender, isDirect: Boolean(event.content?.is_direct) })
    await this.handlers.onInvite?.(roomId, event)
  }

  async stop(): Promise<void> {
    await this.cryptoRuntime?.flush()
    this.sync.stop()
    await this.storage.flush()
    await this.cryptoRuntime?.flush()
  }

  /** 这个房间的一切操作入口（Matrix 语言）。 */
  room(roomId: string): RoomHandle {
    return new RoomHandle(this, roomId)
  }

  /** 刷新并返回已加入房间 id（从服务器拉取）。 */
  joinedRooms(): Promise<string[]> {
    return this.rooms.loadJoinedRoomIds()
  }

  /** 已加入的直接对话房间 id（m.direct 缓存）。 */
  directRoomIds(): string[] {
    return this.dms.getRoomIds()
  }

  /** 与某个用户建立/复用直接对话房间。 */
  async createDirectRoom(userId: string): Promise<RoomHandle> {
    const roomId = await this.dms.ensureDirectRoom(userId)
    return this.room(roomId)
  }

  /**
   * MSC2545：按规范优先级返回当前房间可用的图片包：
   * 1. 账号数据 m.image_pack.rooms 里全局启用的房间包
   * 2. 当前房间自己的 m.room.image_pack 包
   */
  async getImagePacks(roomId: string): Promise<RoomImagePack[]> {
    const result: RoomImagePack[] = []
    const seen = new Set<string>()
    for (const packRoomId of this.imagePackRooms.getRoomIds()) {
      for (const stateKey of this.imagePackRooms.getStateKeys(packRoomId)) {
        const key = `${packRoomId}\0${stateKey}`
        if (seen.has(key)) continue
        try {
          const content = await this.rooms.getImagePack(packRoomId, stateKey)
          if (!content) continue
          seen.add(key)
          result.push({ roomId: packRoomId, stateKey, content })
        } catch (error) {
          this.logger?.debug?.(
            'failed to load image pack %s/%s: %s',
            packRoomId,
            stateKey,
            (error as Error)?.message ?? error,
          )
        }
      }
    }
    const addRoomPacks = async (targetRoomId: string) => {
      for (const pack of await this.rooms.getImagePacks(targetRoomId)) {
        const key = `${pack.roomId}\0${pack.stateKey}`
        if (seen.has(key)) continue
        seen.add(key)
        result.push(pack)
      }
    }
    await addRoomPacks(roomId)

    // 3. canonical space 层级里的图片包（递归，限制层级并防环；用户需要也在该空间里）
    const visitedSpaces = new Set<string>([roomId])
    let frontier = [roomId]
    for (let depth = 0; depth < 10 && frontier.length; depth++) {
      const next: string[] = []
      for (const current of frontier) {
        let snapshot: Awaited<ReturnType<RoomDirectory['getRoomSnapshot']>>
        try {
          snapshot = await this.rooms.getRoomSnapshot(current)
        } catch {
          continue
        }
        for (const parentId of snapshot.canonicalParents ?? []) {
          if (visitedSpaces.has(parentId) || !this.rooms.hasJoined(parentId)) continue
          visitedSpaces.add(parentId)
          next.push(parentId)
          try {
            await addRoomPacks(parentId)
          } catch (error) {
            this.logger?.debug?.(
              'failed to load image packs of canonical space %s: %s',
              parentId,
              (error as Error)?.message ?? error,
            )
          }
        }
      }
      frontier = next
    }
    return result
  }

  /** 在当前可用图片包里按 shortcode 找图片。 */
  async findImagePackImage(
    roomId: string,
    shortcode: string,
  ): Promise<{ pack: RoomImagePack; image: ImagePackImage } | undefined> {
    for (const pack of await this.getImagePacks(roomId)) {
      const image = pack.content.images[shortcode]
      if (image) return { pack, image }
    }
    return undefined
  }

  /** 媒体：上传返回 mxc。 */
  upload(data: Uint8Array, type: string, filename?: string): Promise<string> {
    return this.media.upload(data, type, filename)
  }

  /** 媒体：下载 mxc。 */
  download(mxc: string) {
    return this.media.download(mxc)
  }

  /** 媒体：mxc → 可访问 URL（可能 undefined）。 */
  mediaUrl(mxc?: string): string | undefined {
    return this.media.resolveUrl(mxc)
  }

  async getProfile(userId: string): Promise<Profile> {
    try {
      return await retry('getProfile', () => clientProfile(this.client, userId), { logger: this.logger })
    } catch (error) {
      this.logger?.debug?.('failed to fetch profile of %s: %s', userId, (error as Error)?.message ?? error)
      return {}
    }
  }

  async fetchEvent(roomId: string, eventId: string): Promise<RawRoomMessageEvent> {
    const event = await retry('event', () => this.client.fetchRoomEvent(roomId, eventId), { logger: this.logger })
    return normalizeRawEvent({ room_id: roomId, ...event }, roomId) as RawRoomMessageEvent
  }

  async messages(roomId: string, query: MessageQuery = {}): Promise<MessagePage> {
    const limit = Math.min(query.limit ?? 30, 100)
    const params: { dir: 'b' | 'f'; limit: number; from?: string } = {
      dir: query.dir ?? 'b',
      limit,
    }
    if (query.from) params.from = query.from
    const response: any = await retry(
      'messages',
      () =>
        (this.client.http as any).authedRequest(Method.Get, `/rooms/${encodeURIComponent(roomId)}/messages`, params),
      { logger: this.logger },
    )
    return {
      chunk: (response?.chunk ?? []).map((event: any) => normalizeRawEvent(event, roomId)),
      ...(response?.start ? { start: response.start } : {}),
      ...(response?.end ? { end: response.end } : {}),
    }
  }

  async sendStateEvent(
    roomId: string,
    eventType: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    const response = await retry(
      'sendStateEvent',
      () => this.client.sendStateEvent(roomId, eventType as any, content as any, stateKey),
      { logger: this.logger },
    )
    return response.event_id
  }

  lookupQuote(roomId: string, content: RawRoomMessageEvent['content']): Promise<QuoteLookupResult | undefined> {
    return lookupQuote(roomId, content, (rid, eid) => this.fetchEvent(rid, eid), this.logger)
  }

  async join(roomIdOrAlias: string, via?: string[]): Promise<string> {
    let room: { roomId: string }
    try {
      room = await retry(
        'join',
        () => this.client.joinRoom(roomIdOrAlias, via?.length ? { viaServers: via } : undefined),
        { logger: this.logger },
      )
    } catch (error) {
      // 加入失败时清掉邀请状态，允许之后再次投递/重试
      this.invites.delete(roomIdOrAlias)
      throw error
    }
    this.invites.delete(roomIdOrAlias)
    this.invites.delete(room.roomId)
    this.rooms.markJoined(room.roomId)
    this.rooms.invalidate(room.roomId)
    return room.roomId
  }

  async acceptInvite(roomId: string): Promise<string> {
    const info = this.invites.get(roomId)
    const joinedId = await this.join(roomId)
    // 邀请元信息已消费（join 内部清理）；直接对话需要登记 m.direct
    if (info?.isDirect && info.sender) {
      await this.dms.addDirectRoom(info.sender, joinedId).catch((error) => {
        this.logger?.warn?.('failed to mark %s as direct: %s', joinedId, (error as Error)?.message ?? error)
      })
    }
    return joinedId
  }

  async leave(roomId: string, reason?: string): Promise<void> {
    await retry(
      'leave',
      () =>
        (this.client.http as any).authedRequest(
          Method.Post,
          `/rooms/${encodeURIComponent(roomId)}/leave`,
          undefined,
          reason ? { reason } : {},
        ),
      { logger: this.logger },
    )
    this.invites.delete(roomId)
    this.rooms.markLeft(roomId)
    this.rooms.invalidate(roomId)
  }

  async declineInvite(roomId: string, reason?: string): Promise<void> {
    await this.leave(roomId, reason)
  }

  /** MSC4391：设置最新命令描述全量（由 bot 层在指令变化时调用） */
  setCommandDescriptions(descriptions: Map<string, CommandDescriptionContent>): void {
    this.commandDescriptions = descriptions
  }

  /**
   * MSC4391：把当前命令描述发布为房间状态事件，已发布过的内容自动去重。
   * 没有权限写状态事件时只打日志，不影响其他功能。
   */
  async publishCommandDescriptions(roomId: string, eventType: string): Promise<void> {
    if (!this.commandDescriptions.size) return
    const published = this.publishedDescriptions.get(roomId) ?? new Map<string, string>()
    this.publishedDescriptions.set(roomId, published)

    // 先确认有权限写状态事件，避免每个房间都撞一次 M_FORBIDDEN
    const levels = await this.rooms.getPowerLevels(roomId).catch(() => undefined)
    if (levels) {
      const required = levels.events?.[eventType] ?? levels.state_default ?? 50
      const mine = levels.users?.[this.userId] ?? levels.users_default ?? 0
      if (mine < required) {
        this.logger?.debug?.('skip command descriptions in %s: power level %d < %d', roomId, mine, required)
        return
      }
    }

    for (const [stateKey, content] of this.commandDescriptions) {
      const serialized = JSON.stringify(content)
      if (published.get(stateKey) === serialized) continue
      try {
        await this.sendStateEvent(roomId, eventType, stateKey, content as unknown as Record<string, unknown>)
        published.set(stateKey, serialized)
      } catch (error: any) {
        this.logger?.debug?.(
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

  async invite(roomId: string, userId: string): Promise<void> {
    await retry('invite', () => this.client.invite(roomId, userId), { logger: this.logger })
  }

  async kick(roomId: string, userId: string, reason?: string): Promise<void> {
    await retry('kick', () => this.client.kick(roomId, userId, reason), { logger: this.logger })
  }

  async ban(roomId: string, userId: string, reason?: string): Promise<void> {
    await retry('ban', () => this.client.ban(roomId, userId, reason), { logger: this.logger })
  }

  async unban(roomId: string, userId: string): Promise<void> {
    await retry('unban', () => this.client.unban(roomId, userId), { logger: this.logger })
  }

  async setPowerLevel(roomId: string, userId: string, level: number): Promise<void> {
    await retry('setPowerLevel', () => this.client.setPowerLevel(roomId, userId, level), { logger: this.logger })
  }
}

async function clientProfile(client: SdkMatrixClient, userId: string): Promise<Profile> {
  return (await client.getProfileInfo(userId)) as Profile
}
