import { ClientEvent, type MatrixClient, Method, type Room, RoomEvent, RoomStateEvent, SyncState } from 'matrix-js-sdk'

import { retry } from './errors.ts'
import { type MatrixEvent, type RoomMemberContent, type SyncEventHandlers, toRawEvent } from './events.ts'
import type { LoggerLike } from './logger.ts'
import { filterNameForUser, type Storage } from './storage.ts'

export interface SyncServiceOptions {
  client: MatrixClient
  storage: Storage
  logger?: LoggerLike
}

export interface PendingInvite {
  roomId: string
  event: MatrixEvent<RoomMemberContent>
}

const MAX_DEDUPE = 5000

/**
 * matrix-js-sdk 同步桥接：把 SDK 事件转成稳定的 raw 快照，负责去重、首次同步历史屏蔽、
 * 按房间串行排队以及 sync token 持久化。这里不翻译、不依赖 Satori。
 */
export class SyncService {
  readonly client: MatrixClient
  private readonly storage: Storage
  private readonly logger?: LoggerLike
  private handlers: SyncEventHandlers = {}
  private ignoreBefore = 0
  private joinedAtStart = new Set<string>()
  private readonly seenEvents = new Set<string>()
  private readonly roomQueues = new Map<string, Promise<void>>()
  private readonly listeners: { event: string; listener: (...args: any[]) => void }[] = []
  private started = false
  private syncReady = false
  private syncError?: Error
  private syncWaiter?: {
    resolve: () => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }

  constructor(options: SyncServiceOptions) {
    this.client = options.client
    this.storage = options.storage
    this.logger = options.logger
  }

  getIgnoreBefore(): number {
    return this.ignoreBefore
  }

  /** 等待首次 sync 完成（PREPARED / SYNCING），用于设备验证前确保服务端状态已拉取。 */
  waitForSync(timeoutMs = 30_000): Promise<void> {
    if (this.syncReady) return Promise.resolve()
    if (this.syncError) return Promise.reject(this.syncError)
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.syncWaiter = undefined
        reject(new Error(`timed out waiting for Matrix sync after ${timeoutMs}ms`))
      }, timeoutMs)
      this.syncWaiter = { resolve, reject, timer }
    })
  }

  private notifySyncState(state: string): void {
    if (state === SyncState.Prepared || state === SyncState.Syncing) this.syncReady = true
    if (state === SyncState.Error) this.syncError = new Error('Matrix sync entered ERROR state')
    const waiter = this.syncWaiter
    if (!waiter) return
    if (this.syncReady) {
      clearTimeout(waiter.timer)
      this.syncWaiter = undefined
      waiter.resolve()
    } else if (this.syncError) {
      clearTimeout(waiter.timer)
      this.syncWaiter = undefined
      waiter.reject(this.syncError)
    }
  }

  async start(handlers: SyncEventHandlers, initialJoinedRooms: Iterable<string>): Promise<void> {
    if (this.started) return
    this.started = true
    this.handlers = handlers
    this.joinedAtStart = new Set(initialJoinedRooms)

    const stored = await this.storage.load()
    let hadSyncToken = false
    if (typeof stored.syncToken === 'string' && stored.syncToken) {
      this.client.store.setSyncToken(stored.syncToken)
      hadSyncToken = true
    }
    const userId = this.client.getUserId()
    if (userId && typeof stored.filterId === 'string' && stored.filterId) {
      this.client.store.setFilterIdByName(filterNameForUser(userId), stored.filterId)
    }
    if (!hadSyncToken) this.ignoreBefore = Date.now()

    this.attachListeners()
    // 不拉成员全量 state：成员信息由 RoomDirectory 按需从 /state 拉取并缓存，
    // 这样大房间的首次 sync 不会因为几万条 m.room.member 状态事件变慢。
    await this.client.startClient({ initialSyncLimit: 0, lazyLoadMembers: true })
  }

  stop(): void {
    if (!this.started) return
    this.started = false
    // 停机前把 SDK 当前已处理的 sync token 再写一次，避免刚好在 Sync 事件前停机丢进度
    const currentToken = this.client.store.getSyncToken()
    if (currentToken) {
      const userId = this.client.getUserId()
      const filterId = userId ? this.client.store.getFilterIdByName(filterNameForUser(userId)) : undefined
      void this.storage.saveSyncState({ syncToken: currentToken, ...(filterId ? { filterId } : {}) })
    }
    if (this.syncWaiter) {
      clearTimeout(this.syncWaiter.timer)
      this.syncWaiter.reject(new Error('Matrix sync stopped'))
      this.syncWaiter = undefined
    }
    for (const { event, listener } of this.listeners) {
      ;(this.client as any).removeListener?.(event, listener)
    }
    this.listeners.length = 0
    this.client.stopClient()
  }

  private listen(event: string, listener: (...args: any[]) => void): void {
    ;(this.client as any).on(event, listener)
    this.listeners.push({ event, listener })
  }

  private attachListeners(): void {
    const selfId = this.client.getUserId() ?? ''

    this.listen(ClientEvent.Sync, (state: string, _prevState: string, data: { nextSyncToken?: string } | undefined) => {
      const token = data?.nextSyncToken
      if (token) {
        const userId = this.client.getUserId()
        const filterId = userId ? this.client.store.getFilterIdByName(filterNameForUser(userId)) : undefined
        void this.storage.saveSyncState({ syncToken: token, ...(filterId ? { filterId } : {}) })
      }
      this.notifySyncState(state)
      this.handlers.onSync?.(state, token)
    })

    this.listen(ClientEvent.AccountData, (event: any) => {
      const type = event.getType()
      const content = event.getContent()
      this.handlers.onAccountData?.(type, content)
    })

    this.listen(
      RoomEvent.Timeline,
      (event: any, room: Room | undefined, toStart: boolean, removed: boolean, data: any) => {
        if (!room || removed || toStart || !data?.liveEvent) return
        if (typeof event.isState === 'function' && event.isState()) return
        const raw = toRawEvent(event, room.roomId)
        if (raw.origin_server_ts < this.ignoreBefore) return
        if (!this.remember(raw.event_id)) return
        this.enqueueRoom(room.roomId, () => this.handlers.onTimeline?.(room.roomId, raw))
      },
    )

    this.listen(RoomStateEvent.Events, (event: any, state: any) => {
      const roomId: string | undefined = event.getRoomId?.() ?? state?.roomId
      if (!roomId) return
      const raw = toRawEvent(event, roomId)
      const live = raw.origin_server_ts >= this.ignoreBefore
      if (live && raw.event_id && !this.remember(raw.event_id)) return
      this.enqueueRoom(roomId, () => this.handlers.onState?.(roomId, raw, live))
    })

    this.listen(RoomEvent.MyMembership, (room: Room, membership: string, prevMembership?: string) => {
      const roomId = room.roomId
      if (membership === 'join' && prevMembership !== 'join') {
        const initial = this.joinedAtStart.has(roomId)
        if (initial) this.joinedAtStart.delete(roomId)
        const memberEvent = room.currentState.getStateEvents('m.room.member', selfId)
        const raw = memberEvent ? toRawEvent(memberEvent, roomId) : undefined
        this.enqueueRoom(roomId, () =>
          this.handlers.onMyMembership?.({
            roomId,
            membership,
            ...(prevMembership ? { prevMembership } : {}),
            ...(raw ? { event: raw } : {}),
            initial,
          }),
        )
      } else if (
        (membership === 'leave' || membership === 'ban') &&
        (prevMembership === 'join' || prevMembership === undefined)
      ) {
        this.joinedAtStart.delete(roomId)
        const memberEvent = room.currentState.getStateEvents('m.room.member', selfId)
        const raw = memberEvent ? toRawEvent(memberEvent, roomId) : undefined
        this.enqueueRoom(roomId, () =>
          this.handlers.onMyMembership?.({
            roomId,
            membership,
            ...(prevMembership ? { prevMembership } : {}),
            ...(raw ? { event: raw } : {}),
            initial: false,
          }),
        )
      }
    })

    this.listen(ClientEvent.Room, (room: Room) => {
      if (room.getMyMembership() !== 'invite') return
      const inviteEvent = room.currentState.getStateEvents('m.room.member', selfId)
      if (!inviteEvent) return
      const raw = toRawEvent(inviteEvent, room.roomId) as MatrixEvent<RoomMemberContent>
      this.enqueueRoom(room.roomId, () => this.handlers.onInvite?.(room.roomId, raw))
    })

    this.listen(RoomEvent.TimelineReset, (room: Room | undefined) => {
      if (!room?.roomId) return
      this.handlers.onTimelineReset?.(room.roomId)
    })

    this.listen(RoomEvent.TimelineRefresh, (room: Room | undefined) => {
      if (!room?.roomId) return
      this.handlers.onTimelineReset?.(room.roomId)
    })
  }

  private remember(eventId: string): boolean {
    if (!eventId) return true
    if (this.seenEvents.has(eventId)) return false
    this.seenEvents.add(eventId)
    if (this.seenEvents.size > MAX_DEDUPE) {
      const first = this.seenEvents.values().next().value
      if (first !== undefined) this.seenEvents.delete(first)
    }
    return true
  }

  private enqueueRoom(roomId: string, task: () => void | Promise<void>): void {
    const previous = this.roomQueues.get(roomId) ?? Promise.resolve()
    const run = previous.then(task, task).catch((error) => {
      this.logger?.warn?.('failed to process event in %s: %s', roomId, (error as Error)?.message ?? error)
    })
    const tail = run.then(() => undefined)
    this.roomQueues.set(roomId, tail)
    void tail.finally(() => {
      if (this.roomQueues.get(roomId) === tail) this.roomQueues.delete(roomId)
    })
  }

  /**
   * 增量 sync 不会重发停机期间的邀请，启动时要主动做一次不带 since 的全量 sync 补拉。
   */
  async fetchPendingInvites(excludeRoomIds: string[] = []): Promise<PendingInvite[]> {
    const selfId = this.client.getUserId()
    if (!selfId) return []
    const roomFilter: Record<string, unknown> = {
      timeline: { limit: 0 },
      state: { limit: 0, lazy_load_members: true },
    }
    if (excludeRoomIds.length) roomFilter.not_rooms = excludeRoomIds
    const response: any = await retry(
      'pendingInvites',
      () =>
        (this.client.http as any).authedRequest(Method.Get, '/sync', {
          timeout: 0,
          filter: JSON.stringify({ room: roomFilter }),
        }),
      { logger: this.logger },
    )
    const result: PendingInvite[] = []
    for (const [roomId, room] of Object.entries<any>(response?.rooms?.invite ?? {})) {
      const events: any[] = room?.invite_state?.events ?? []
      const event = events.find(
        (item) => item.type === 'm.room.member' && item.state_key === selfId && item.content?.membership === 'invite',
      )
      if (!event) continue
      result.push({
        roomId,
        event: {
          type: 'm.room.member',
          event_id: event.event_id ?? '',
          room_id: roomId,
          sender: event.sender ?? '',
          origin_server_ts: event.origin_server_ts ?? Date.now(),
          state_key: selfId,
          content: event.content ?? { membership: 'invite' },
        } as MatrixEvent<RoomMemberContent>,
      })
    }
    return result
  }
}
