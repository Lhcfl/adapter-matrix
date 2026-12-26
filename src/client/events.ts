import type { MatrixEvent as SdkMatrixEvent } from 'matrix-js-sdk'
import { msc2545, type RoomImagePack } from '../msc/msc2545.ts'
import { msc4144, type PerMessageProfile } from '../msc/msc4144.ts'
import { msc4274 } from '../msc/msc4274.ts'

/** MSC4274 媒体画廊 msgtype（未稳定，使用 unstable prefix）。 */
export const GALLERY_MSGTYPE = msc4274.prefix.gallery
export const GALLERY_STABLE_MSGTYPE = msc4274.prefixs.gallery.stable

/** MSC4144 每消息 profile 字段（未稳定，使用 unstable prefix）。 */
export const PER_MESSAGE_PROFILE = msc4144.prefix.profile
export type { PerMessageProfile }

/** MSC2545 稳定标识符（已合并稳定）。 */
export const IMAGE_PACK_STATE = msc2545.prefix.image_pack
export const IMAGE_PACK_ROOMS = msc2545.prefix.image_pack_rooms

/**
 * Matrix 侧协议类型与规范化快照。
 * 这里只声明适配器真正读写的字段；matrix-js-sdk 类实例不离开 client/。
 */

export interface Profile {
  displayname?: string
  avatar_url?: string
}

export interface Mentions {
  user_ids?: string[]
  room?: boolean
}

export interface RelatesTo {
  rel_type?: 'm.replace' | 'm.annotation' | 'm.thread'
  event_id?: string
  key?: string
  'm.in_reply_to'?: { event_id: string }
  is_falling_back?: boolean
}

export interface FileInfo {
  mimetype?: string
  size?: number
  w?: number
  h?: number
  duration?: number
}

export interface EncryptedFile {
  url: string
  mimetype?: string
  key?: unknown
}

export interface RoomMessageContent {
  /** MSC4274 画廊：有序媒体项（每条与 m.image 等 content 同构，用 itemtype 标识） */
  itemtypes?: Array<Record<string, unknown>>
  msgtype: string
  body?: string
  format?: 'org.matrix.custom.html' | string
  formatted_body?: string
  filename?: string
  info?: FileInfo
  url?: string
  file?: EncryptedFile
  'm.mentions'?: Mentions
  'm.relates_to'?: RelatesTo
  'm.new_content'?: RoomMessageContent
  /** MSC4144 per-message profile（未稳定，只使用 unstable prefix） */
  [PER_MESSAGE_PROFILE]?: Record<string, unknown>
}

export interface MatrixEvent<T = unknown> {
  type: string
  event_id: string
  room_id: string
  sender: string
  origin_server_ts: number
  state_key?: string
  content: T
  unsigned?: {
    age?: number
    redacted_because?: MatrixEvent
  }
  redacts?: string
}

export type RawRoomMessageEvent = MatrixEvent<RoomMessageContent>

export interface StickerContent {
  body?: string
  url?: string
  file?: EncryptedFile
  filename?: string
  info?: FileInfo
}

export interface PowerLevels {
  users?: Record<string, number>
  users_default?: number
  events?: Record<string, number>
  events_default?: number
  state_default?: number
  invite?: number
  kick?: number
  ban?: number
  redact?: number
  notifications?: { room?: number }
}

export interface RoomMemberContent {
  membership: 'invite' | 'join' | 'leave' | 'ban' | 'knock'
  displayname?: string
  avatar_url?: string
  reason?: string
  is_direct?: boolean
}

export interface ReactionContent {
  'm.relates_to': { rel_type: 'm.annotation'; event_id: string; key: string }
}

export interface RedactionContent {
  reason?: string
}

export interface RoomNameContent {
  name?: string
}

export interface RoomTopicContent {
  topic?: string
}

export interface RoomAvatarContent {
  url?: string
}

export interface RoomCreateContent {
  type?: string
  room_version?: string
  predecessor?: { room_id?: string; event_id?: string }
}

export interface SpaceChildContent {
  via?: string[]
  order?: string
  suggested?: boolean
}

export interface MediaUrlInfo {
  server: string
  mediaId: string
}

/** 房间快照：由 client/rooms.ts 维护，translation 只读。 */
export interface SpaceChildSnapshot {
  roomId: string
  via: string[]
  order?: string
  suggested?: boolean
}

export interface RoomSnapshot {
  id: string
  name?: string
  topic?: string
  avatarUrl?: string
  isSpace: boolean
  isDirect: boolean
  membership?: RoomMemberContent['membership']
  spaceChildren: SpaceChildSnapshot[]
  powerLevels: PowerLevels
  encryptionEnabled: boolean
  /** MSC2545 房间图片包（state_key 排序） */
  imagePacks?: RoomImagePack[]
  /** 通过 m.space.parent canonical 标记的父空间（按 id 排序） */
  canonicalParents?: string[]
}

export interface MemberSnapshot {
  userId: string
  membership: RoomMemberContent['membership']
  displayname?: string
  avatarUrl?: string
}

/** 待上传媒体：sender 上传（mxc）后写入事件 content；src/data 二选一。 */
export interface OutboundMedia {
  src?: string
  data?: Uint8Array
  type?: string
  filename?: string
  /** matrix msgtype（satori 元素 kind 的翻译在 translation 完成） */
  msgtype: 'm.image' | 'm.video' | 'm.audio' | 'm.file'
}

/**
 * 待发送的一条 m.room.message。
 * content 已由 translation 构造完整（body/formatted_body/mentions/relations）；
 * media: 待上传媒体列表——单条时按对应 msgtype 构造 content，多条时要求 msgtype 为
 * GALLERY_MSGTYPE 且 content.itemtypes 已有与 media 一一对应的项，sender 上传后填 url/info。
 */
export interface OutboundEvent {
  /** 默认 m.room.message；MSC2545 sticker 使用 m.sticker */
  eventType?: string
  content: Record<string, unknown>
  media?: OutboundMedia[]
}

export interface SendResult {
  ids: string[]
  errors: Error[]
}

export interface SyncEventHandlers {
  onTimeline?: (roomId: string, event: MatrixEvent<any>) => void | Promise<void>
  onState?: (roomId: string, event: MatrixEvent<any>, live: boolean) => void | Promise<void>
  onInvite?: (roomId: string, event: MatrixEvent<RoomMemberContent>) => void | Promise<void>
  onMyMembership?: (payload: MyMembershipPayload) => void | Promise<void>
  onAccountData?: (type: string, content: unknown) => void
  onSync?: (state: string, nextSyncToken?: string) => void
  onTimelineReset?: (roomId: string) => void
}

export interface MyMembershipPayload {
  roomId: string
  membership: string
  prevMembership?: string
  event?: MatrixEvent<any>
  /** 启动时已经加入的房间，首个 join 不算新加入 */
  initial: boolean
}

/**
 * 把 matrix-js-sdk 的 MatrixEvent 还原成独立快照。
 * content / unsigned 必须深拷贝：SDK 收到 redaction / m.replace 时会原地修改事件对象，
 * 而后续解码是异步的。
 */
export function toRawEvent(sdkEvent: SdkMatrixEvent, roomId?: string): MatrixEvent<any> {
  const raw = sdkEvent.event as Partial<MatrixEvent<any>>
  const content = raw.content && typeof raw.content === 'object' ? structuredClone(raw.content) : {}
  const unsigned = raw.unsigned && typeof raw.unsigned === 'object' ? structuredClone(raw.unsigned) : raw.unsigned
  return {
    ...raw,
    type: raw.type ?? sdkEvent.getType(),
    content,
    unsigned,
    sender: raw.sender ?? sdkEvent.getSender() ?? '',
    origin_server_ts: raw.origin_server_ts ?? sdkEvent.getTs(),
    event_id: raw.event_id ?? sdkEvent.getId() ?? '',
    room_id: raw.room_id ?? sdkEvent.getRoomId() ?? roomId ?? '',
  } as MatrixEvent<any>
}

/** MSC4391 命令参数类型（纯协议类型，见 internal/commands.ts 的映射逻辑） */
export type PrimitiveType =
  'string' | 'integer' | 'boolean' | 'user_id' | 'server_name' | 'room_alias' | 'room_id' | 'event_id'

export interface PrimitiveSchema {
  schema_type: 'primitive'
  type: PrimitiveType
}

export interface ArraySchema {
  schema_type: 'array'
  items: PrimitiveSchema | UnionSchema | LiteralSchema
}

export interface UnionSchema {
  schema_type: 'union'
  variants: (PrimitiveSchema | LiteralSchema)[]
}

export interface LiteralSchema {
  schema_type: 'literal'
  value: string | number | boolean
  literal_type: 'string' | 'integer' | 'boolean'
}

export type TypeSchema = PrimitiveSchema | ArraySchema | UnionSchema | LiteralSchema

/** MSC1767 Extensible Events 的 m.text 块 */
export interface TextBlock {
  'm.text': { body: string }[]
}

export interface CommandParameter {
  key: string
  schema: TypeSchema
  description?: TextBlock
  optional?: boolean
}

/** MSC4391 命令描述状态事件 content */
export interface CommandDescriptionContent {
  command: string
  description?: TextBlock
  parameters?: CommandParameter[]
}
