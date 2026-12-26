import { type ImagePackRoomsContent, msc2545 } from '../msc/msc2545.ts'
import type { LoggerLike } from './logger.ts'

export interface ImagePackRoomsTransport {
  loadContent(userId: string): Promise<unknown>
  saveContent(userId: string, content: ImagePackRoomsContent): Promise<void>
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { errcode?: string; httpStatus?: number; data?: { errcode?: string } }
  return record.errcode === 'M_NOT_FOUND' || record.data?.errcode === 'M_NOT_FOUND' || record.httpStatus === 404
}

/**
 * MSC2545 m.image_pack.rooms 账号数据：记录用户全局启用的房间图片包。
 * 状态只保存在这里，启动时从服务器读取，account data 更新时刷新。
 */
export class ImagePackRooms {
  private readonly selfUserId: string
  private readonly transport: ImagePackRoomsTransport
  private readonly logger: LoggerLike | undefined
  private rooms = new Map<string, Map<string, Record<string, unknown>>>()
  private loaded = false

  constructor(selfUserId: string, transport: ImagePackRoomsTransport, logger?: LoggerLike) {
    this.selfUserId = selfUserId
    this.transport = transport
    this.logger = logger
  }

  update(content: unknown): void {
    this.rooms.clear()
    const normalized = msc2545.normalizeImagePackRooms(content)
    if (normalized) {
      for (const [roomId, stateKeys] of Object.entries(normalized.rooms)) {
        const map = new Map<string, Record<string, unknown>>()
        for (const [stateKey, value] of Object.entries(stateKeys)) map.set(stateKey, value)
        this.rooms.set(roomId, map)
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
      this.logger?.warn?.('failed to load m.image_pack.rooms: %s', (error as Error)?.message ?? error)
      this.loaded = true
    }
  }

  async refresh(): Promise<void> {
    this.loaded = false
    await this.load()
  }

  getContent(): ImagePackRoomsContent {
    const rooms: ImagePackRoomsContent['rooms'] = {}
    for (const [roomId, stateKeys] of this.rooms) {
      rooms[roomId] = {}
      for (const [stateKey, value] of stateKeys) rooms[roomId][stateKey] = { ...value }
    }
    return { rooms }
  }

  private async persist(): Promise<void> {
    await this.transport.saveContent(this.selfUserId, this.getContent())
  }

  has(roomId: string, stateKey: string): boolean {
    return this.rooms.get(roomId)?.has(stateKey) ?? false
  }

  isRoomEnabled(roomId: string): boolean {
    return this.rooms.has(roomId)
  }

  getRoomIds(): string[] {
    return [...this.rooms.keys()]
  }

  getStateKeys(roomId: string): string[] {
    return [...(this.rooms.get(roomId)?.keys() ?? [])]
  }

  async add(roomId: string, stateKey: string): Promise<void> {
    if (!this.loaded) await this.load()
    const stateKeys = this.rooms.get(roomId) ?? new Map<string, Record<string, unknown>>()
    if (stateKeys.has(stateKey)) return
    stateKeys.set(stateKey, {})
    this.rooms.set(roomId, stateKeys)
    await this.persist()
  }

  async remove(roomId: string, stateKey: string): Promise<void> {
    if (!this.loaded) await this.load()
    const stateKeys = this.rooms.get(roomId)
    if (!stateKeys?.delete(stateKey)) return
    if (!stateKeys.size) this.rooms.delete(roomId)
    await this.persist()
  }
}
