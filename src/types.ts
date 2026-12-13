/**
 * 只声明这个 adapter 真正读写的 Matrix 字段。
 * 其余情况一律当作 unknown content 处理，避免手抄一遍完整的 Matrix 类型表。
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
  msgtype: string
  body: string
  format?: 'org.matrix.custom.html' | string
  formatted_body?: string
  filename?: string
  info?: FileInfo
  url?: string
  file?: EncryptedFile
  'm.mentions'?: Mentions
  'm.relates_to'?: RelatesTo
  'm.new_content'?: RoomMessageContent
}

export interface MatrixEvent<T = any> {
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

export type RoomEvent = MatrixEvent<RoomMessageContent>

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
