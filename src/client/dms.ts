import type { RoomMemberContent } from './events.ts'
import type { LoggerLike } from './logger.ts'

export interface DirectTransport {
  loadContent(userId: string): Promise<unknown>
  saveContent(userId: string, content: Record<string, string[]>): Promise<void>
  getMembership(roomId: string, userId: string): Promise<RoomMemberContent['membership'] | undefined>
  createRoom(userId: string): Promise<string>
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { errcode?: string; httpStatus?: number; data?: { errcode?: string } }
  return record.errcode === 'M_NOT_FOUND' || record.data?.errcode === 'M_NOT_FOUND' || record.httpStatus === 404
}

/**
 * m.direct account data 映射：对方 userId -> 私聊房间 id 列表。
 * 状态只保存在这里，不单独落盘；启动时从服务器读取，account data 更新时刷新。
 */
export class DirectMessages {
  private readonly selfUserId: string
  private readonly transport: DirectTransport
  private readonly logger: LoggerLike | undefined
  private readonly map = new Map<string, string[]>()
  private loaded = false

  constructor(selfUserId: string, transport: DirectTransport, logger?: LoggerLike) {
    this.selfUserId = selfUserId
    this.transport = transport
    this.logger = logger
  }

  update(content: unknown): void {
    this.map.clear()
    if (content && typeof content === 'object' && !Array.isArray(content)) {
      for (const [userId, rooms] of Object.entries(content as Record<string, unknown>)) {
        if (!Array.isArray(rooms)) continue
        const ids = rooms.filter((roomId): roomId is string => typeof roomId === 'string' && roomId.length > 0)
        if (ids.length) this.map.set(userId, [...new Set(ids)])
      }
    }
    this.loaded = true
  }

  async load(): Promise<void> {
    if (this.loaded) return
    try {
      const content = await this.transport.loadContent(this.selfUserId)
      this.update(content ?? {})
    } catch (error) {
      if (isNotFound(error)) {
        this.update({})
        return
      }
      // 网络错误等不要把已加载的映射清空；下次可重新尝试
      this.logger?.warn?.('failed to load m.direct: %s', (error as Error)?.message ?? error)
      this.loaded = true
    }
  }

  /** 重新从服务器拉取 m.direct（账号数据更新失败时手动刷新用）。 */
  async refresh(): Promise<void> {
    this.loaded = false
    await this.load()
  }

  private async persist(): Promise<void> {
    const content: Record<string, string[]> = {}
    for (const [userId, rooms] of this.map) content[userId] = [...rooms]
    await this.transport.saveContent(this.selfUserId, content)
  }

  isDirect(roomId: string): boolean {
    for (const rooms of this.map.values()) {
      if (rooms.includes(roomId)) return true
    }
    return false
  }

  getRoomIds(): string[] {
    const result: string[] = []
    const seen = new Set<string>()
    for (const rooms of this.map.values()) {
      for (const roomId of rooms) {
        if (seen.has(roomId)) continue
        seen.add(roomId)
        result.push(roomId)
      }
    }
    return result
  }

  getUsersForRoom(roomId: string): string[] {
    const users: string[] = []
    for (const [userId, rooms] of this.map) {
      if (rooms.includes(roomId)) users.push(userId)
    }
    return users
  }

  getRoomsForUser(userId: string): string[] {
    return [...(this.map.get(userId) ?? [])]
  }

  async addDirectRoom(userId: string, roomId: string): Promise<void> {
    if (!this.loaded) await this.load()
    const rooms = this.map.get(userId) ?? []
    if (!rooms.includes(roomId)) {
      rooms.unshift(roomId)
      this.map.set(userId, rooms)
      await this.persist()
    }
  }

  private async stillInRoom(roomId: string, userId: string): Promise<boolean | undefined> {
    try {
      const self = await this.transport.getMembership(roomId, this.selfUserId)
      if (self !== 'join' && self !== 'invite') return false
      const target = await this.transport.getMembership(roomId, userId)
      return target === 'join' || target === 'invite'
    } catch (error) {
      this.logger?.debug?.('failed to check DM room %s membership: %s', roomId, (error as Error)?.message ?? error)
      // 网络/服务端错误无法确认成员关系时保留映射，不能误删 m.direct
      return undefined
    }
  }

  /** 在映射里找目标用户且双方仍在房间里的现有私聊；过期项顺手清理并写回。 */
  async findRoomForUser(userId: string): Promise<string | undefined> {
    if (!this.loaded) await this.load()
    const rooms = this.map.get(userId) ?? []
    const keep: string[] = []
    for (const roomId of rooms) {
      const status = await this.stillInRoom(roomId, userId)
      if (status !== false) keep.push(roomId)
    }
    if (keep.length !== rooms.length) {
      if (keep.length) this.map.set(userId, keep)
      else this.map.delete(userId)
      await this.persist()
    }
    return keep[0]
  }

  /** 复用已有私聊，没有则创建房间、邀请对方并写入 m.direct。 */
  async ensureDirectRoom(userId: string): Promise<string> {
    const existing = await this.findRoomForUser(userId)
    if (existing) return existing
    if (!this.loaded) await this.load()
    const roomId = await this.transport.createRoom(userId)
    const rooms = this.map.get(userId) ?? []
    rooms.unshift(roomId)
    this.map.set(userId, rooms)
    await this.persist()
    return roomId
  }
}
