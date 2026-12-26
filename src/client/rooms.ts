import { type ImagePackContent, msc2545, type RoomImagePack } from '../msc/msc2545.ts'
import type {
  MatrixEvent,
  MemberSnapshot,
  PowerLevels,
  RoomAvatarContent,
  RoomCreateContent,
  RoomMemberContent,
  RoomNameContent,
  RoomSnapshot,
  RoomTopicContent,
  SpaceChildContent,
  SpaceChildSnapshot,
} from './events.ts'
import type { LoggerLike } from './logger.ts'

export interface RoomDataSource {
  fetchJoinedRoomIds(): Promise<string[]>
  fetchRoomState(roomId: string): Promise<MatrixEvent<any>[]>
}

interface RoomEntry {
  snapshot: RoomSnapshot
  members: Map<string, MemberSnapshot>
  spaceChildren: Map<string, SpaceChildSnapshot>
  imagePacks: Map<string, ImagePackContent>
  canonicalParents: Set<string>
  loaded: boolean
}

export interface RoomDirectoryOptions {
  isDirect?: (roomId: string) => boolean
  logger?: LoggerLike
}

export function emptyRoomSnapshot(roomId: string, isDirect = false): RoomSnapshot {
  return {
    id: roomId,
    isSpace: false,
    isDirect,
    spaceChildren: [],
    imagePacks: [],
    canonicalParents: [],
    powerLevels: {},
    encryptionEnabled: false,
  }
}

export function powerLevelOf(levels: PowerLevels, userId: string): number {
  return levels.users?.[userId] ?? levels.users_default ?? 0
}

function memberFromContent(userId: string, content: RoomMemberContent): MemberSnapshot {
  return {
    userId,
    membership: content.membership,
    ...(content.displayname ? { displayname: content.displayname } : {}),
    ...(content.avatar_url ? { avatarUrl: content.avatar_url } : {}),
  }
}

function sortSpaceChildren(children: Map<string, SpaceChildSnapshot>): SpaceChildSnapshot[] {
  return [...children.values()].sort((a, b) => {
    if (a.order !== undefined && b.order !== undefined && a.order !== b.order) {
      return a.order < b.order ? -1 : 1
    }
    if (a.order !== undefined && b.order === undefined) return -1
    if (a.order === undefined && b.order !== undefined) return 1
    return a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0
  })
}

/**
 * 房间目录：房间快照、成员、权限、空间子房间的唯一缓存。
 * 缓存按需从服务器拉取整房间状态；并发请求合并；所有状态事件都用来更新缓存。
 */
export class RoomDirectory {
  private readonly source: RoomDataSource
  private readonly isDirectLookup: ((roomId: string) => boolean) | undefined
  private readonly logger: LoggerLike | undefined
  private readonly entries = new Map<string, RoomEntry>()
  private readonly loading = new Map<string, Promise<RoomEntry>>()
  private readonly generations = new Map<string, number>()
  private readonly joinedRoomIds = new Set<string>()

  constructor(source: RoomDataSource, options: RoomDirectoryOptions = {}) {
    this.source = source
    this.isDirectLookup = options.isDirect
    this.logger = options.logger
  }

  async loadJoinedRoomIds(): Promise<string[]> {
    const ids = await this.source.fetchJoinedRoomIds()
    this.joinedRoomIds.clear()
    for (const id of ids) this.joinedRoomIds.add(id)
    return [...this.joinedRoomIds]
  }

  getJoinedRoomIds(): string[] {
    return [...this.joinedRoomIds]
  }

  hasJoined(roomId: string): boolean {
    return this.joinedRoomIds.has(roomId)
  }

  markJoined(roomId: string): void {
    this.joinedRoomIds.add(roomId)
  }

  markLeft(roomId: string): void {
    this.joinedRoomIds.delete(roomId)
  }

  /** 时间线 gap / limited 后房间状态可能缺失，淘汰缓存下次重新拉。 */
  invalidate(roomId: string): void {
    this.entries.delete(roomId)
    this.loading.delete(roomId)
    this.generations.set(roomId, (this.generations.get(roomId) ?? 0) + 1)
  }

  private async ensureLoaded(roomId: string): Promise<RoomEntry> {
    const cached = this.entries.get(roomId)
    if (cached?.loaded) return cached
    const pending = this.loading.get(roomId)
    if (pending) return pending

    const generation = this.generations.get(roomId) ?? 0
    const promise = this.loadRoom(roomId, generation).finally(() => {
      if (this.loading.get(roomId) === promise) this.loading.delete(roomId)
    })
    this.loading.set(roomId, promise)
    return promise
  }

  private async loadRoom(roomId: string, generation: number): Promise<RoomEntry> {
    const events = await this.source.fetchRoomState(roomId)
    const entry: RoomEntry = {
      snapshot: emptyRoomSnapshot(roomId, false),
      members: new Map(),
      spaceChildren: new Map(),
      imagePacks: new Map(),
      canonicalParents: new Set(),
      loaded: true,
    }
    for (const event of events) applyEventToEntry(entry, event)
    entry.snapshot = buildSnapshot(entry)
    if ((this.generations.get(roomId) ?? 0) === generation) {
      this.entries.set(roomId, entry)
    }
    return entry
  }

  private withDirect(entry: RoomEntry): RoomSnapshot {
    const isDirect = this.isDirectLookup?.(entry.snapshot.id) ?? entry.snapshot.isDirect
    return isDirect === entry.snapshot.isDirect ? entry.snapshot : { ...entry.snapshot, isDirect }
  }

  async getRoomSnapshot(roomId: string): Promise<RoomSnapshot> {
    const entry = await this.ensureLoaded(roomId)
    return this.withDirect(entry)
  }

  getCachedRoomSnapshot(roomId: string): RoomSnapshot | undefined {
    const entry = this.entries.get(roomId)
    return entry ? this.withDirect(entry) : undefined
  }

  /** 状态事件到达时更新已加载的缓存；未加载的房间等按需拉取时自然会拿到最新状态。 */
  applyStateEvent(roomId: string, event: MatrixEvent<any>): void {
    const entry = this.entries.get(roomId)
    if (!entry) return
    applyEventToEntry(entry, event)
    entry.snapshot = buildSnapshot(entry)
  }

  async getMember(roomId: string, userId: string): Promise<MemberSnapshot | undefined> {
    const entry = await this.ensureLoaded(roomId)
    return entry.members.get(userId)
  }

  async getMembers(roomId: string): Promise<MemberSnapshot[]> {
    const entry = await this.ensureLoaded(roomId)
    return [...entry.members.values()]
  }

  async getPowerLevels(roomId: string): Promise<PowerLevels> {
    const entry = await this.ensureLoaded(roomId)
    return entry.snapshot.powerLevels
  }

  async getPowerLevel(roomId: string, userId: string): Promise<number> {
    const levels = await this.getPowerLevels(roomId)
    return powerLevelOf(levels, userId)
  }

  async isSpace(roomId: string): Promise<boolean> {
    try {
      const entry = await this.ensureLoaded(roomId)
      return entry.snapshot.isSpace
    } catch (error) {
      this.logger?.debug?.('failed to determine whether %s is a space: %s', roomId, (error as Error)?.message ?? error)
      return false
    }
  }

  async getSpaceChildren(roomId: string): Promise<SpaceChildSnapshot[]> {
    const entry = await this.ensureLoaded(roomId)
    return entry.snapshot.spaceChildren
  }

  /** MSC2545：房间里的所有 m.room.image_pack 状态事件。 */
  async getImagePacks(roomId: string): Promise<RoomImagePack[]> {
    const entry = await this.ensureLoaded(roomId)
    return entry.snapshot.imagePacks ?? []
  }

  /** MSC2545：按 state_key 取某个图片包。 */
  async getImagePack(roomId: string, stateKey: string): Promise<ImagePackContent | undefined> {
    const entry = await this.ensureLoaded(roomId)
    return entry.imagePacks.get(stateKey)
  }
}

function buildSnapshot(entry: RoomEntry): RoomSnapshot {
  return {
    ...entry.snapshot,
    spaceChildren: sortSpaceChildren(entry.spaceChildren),
    imagePacks: [...entry.imagePacks.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([stateKey, content]) => ({ roomId: entry.snapshot.id, stateKey, content })),
    canonicalParents: [...entry.canonicalParents].sort(),
    powerLevels: entry.snapshot.powerLevels,
  }
}

function applyEventToEntry(entry: RoomEntry, event: MatrixEvent<any>): void {
  const snapshot = entry.snapshot
  switch (event.type) {
    case 'm.room.create': {
      const content = (event.content ?? {}) as RoomCreateContent
      snapshot.isSpace = content.type === 'm.space'
      break
    }
    case 'm.room.name': {
      const content = (event.content ?? {}) as RoomNameContent
      snapshot.name = content.name || undefined
      break
    }
    case 'm.room.topic': {
      const content = (event.content ?? {}) as RoomTopicContent
      snapshot.topic = content.topic || undefined
      break
    }
    case 'm.room.avatar': {
      const content = (event.content ?? {}) as RoomAvatarContent
      snapshot.avatarUrl = content.url || undefined
      break
    }
    case 'm.room.power_levels': {
      snapshot.powerLevels = (event.content ?? {}) as PowerLevels
      break
    }
    case 'm.room.encryption': {
      snapshot.encryptionEnabled = true
      break
    }
    case 'm.room.member': {
      const userId = event.state_key
      if (!userId) break
      const content = (event.content ?? {}) as RoomMemberContent
      if (content.membership) entry.members.set(userId, memberFromContent(userId, content))
      break
    }
    case msc2545.prefix.image_pack: {
      const stateKey = event.state_key ?? ''
      const content = msc2545.normalizeImagePack(event.content)
      if (!content) entry.imagePacks.delete(stateKey)
      else entry.imagePacks.set(stateKey, content)
      break
    }
    case 'm.space.parent': {
      const parentId = event.state_key
      if (!parentId) break
      const content = (event.content ?? {}) as { canonical?: unknown }
      if (content.canonical === true) entry.canonicalParents.add(parentId)
      else entry.canonicalParents.delete(parentId)
      break
    }
    case 'm.space.child': {
      const childId = event.state_key
      if (!childId) break
      const content = (event.content ?? {}) as SpaceChildContent
      if (!content || Object.keys(content).length === 0) {
        entry.spaceChildren.delete(childId)
        break
      }
      const via = Array.isArray(content.via)
        ? content.via.filter((server): server is string => typeof server === 'string')
        : []
      entry.spaceChildren.set(childId, {
        roomId: childId,
        via,
        ...(typeof content.order === 'string' ? { order: content.order } : {}),
        ...(typeof content.suggested === 'boolean' ? { suggested: content.suggested } : {}),
      })
      break
    }
    default:
      break
  }
}
