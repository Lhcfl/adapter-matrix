import type { ImagePackContent, RoomImagePack } from '../msc/msc2545.ts'
import { msc4144 } from '../msc/msc4144.ts'
import {
  type MatrixEvent,
  type MemberSnapshot,
  type OutboundEvent,
  PER_MESSAGE_PROFILE,
  type PerMessageProfile,
  type PowerLevels,
  type RawRoomMessageEvent,
  type RoomMemberContent,
  type RoomMessageContent,
  type RoomSnapshot,
  type SpaceChildSnapshot,
} from './events.ts'
import type { MatrixClient, MessagePage, MessageQuery } from './index.ts'
import type { QuoteLookupResult } from './relations.ts'

const msgtypeOf = { image: 'm.image', video: 'm.video', audio: 'm.audio', file: 'm.file' } as const

/** 文本/富文本消息输入（Matrix 语言：body / formatted_body / MSC3952 mentions / 回复）。 */
export interface RoomMessageInput {
  text: string
  /** HTML 富文本 → formatted_body + format 头 */
  formattedText?: string
  mentions?: string[]
  mentionRoom?: boolean
  replyTo?: string
  /** MSC4144 per-message profile；非空 displayname 会自动生成 fallback */
  profile?: PerMessageProfile
  /** 自由扩展字段，直接并入 content（MSC 特性 / 自定义字段） */
  extra?: Record<string, unknown>
}

/** 媒体消息输入：src/data 二选一，client 负责加载并上传为 mxc。 */
export interface RoomMediaInput {
  kind: 'image' | 'video' | 'audio' | 'file'
  data?: Uint8Array
  url?: string
  filename?: string
  mime?: string
  replyTo?: string
  /** MSC4144 per-message profile；媒体 fallback 由 sender 生成 */
  profile?: PerMessageProfile
}

/** MSC2545 sticker（m.sticker 事件）发送输入。 */
export interface RoomStickerInput {
  data?: Uint8Array
  url?: string
  filename?: string
  mime?: string
  body?: string
  info?: Record<string, unknown>
  replyTo?: string
}

/**
 * 房间句柄：对单个房间的一切 Matrix 操作入口。
 * 只表达 Matrix 语言；Satori 语义的翻译由 bot/ + internal/ 负责。
 */
export class RoomHandle {
  constructor(
    private readonly client: MatrixClient,
    public readonly roomId: string,
  ) {}

  get id(): string {
    return this.roomId
  }

  /** 发送文本/富文本消息，返回事件 id。 */
  async sendMessage(input: RoomMessageInput): Promise<string> {
    const content = buildTextContent(input, input.replyTo)
    return this.sendOrThrow([{ content }])
  }

  /** 发送媒体消息（先上传再发），返回事件 id。 */
  async sendMedia(input: RoomMediaInput): Promise<string> {
    const msgtype = msgtypeOf[input.kind]
    const profile = prepareProfile(input.profile)
    const content = withReply(
      {
        msgtype,
        ...(profile ? { [PER_MESSAGE_PROFILE]: profileContent(profile, Boolean(profile.displayname)) } : {}),
      },
      input.replyTo,
    )
    return this.sendOrThrow([
      {
        content,
        media: [
          {
            msgtype,
            ...(input.data !== undefined ? { data: input.data } : {}),
            ...(input.url !== undefined ? { src: input.url } : {}),
            ...(input.filename !== undefined ? { filename: input.filename } : {}),
            ...(input.mime !== undefined ? { type: input.mime } : {}),
          },
        ],
      },
    ])
  }

  /** MSC2545：发送 m.sticker 事件。 */
  async sendSticker(input: RoomStickerInput): Promise<string> {
    const content = withReply(
      {
        ...(input.body ? { body: input.body } : {}),
        ...(input.info ? { info: input.info } : {}),
      },
      input.replyTo,
    )
    return this.sendOrThrow([
      {
        eventType: 'm.sticker',
        content,
        media: [
          {
            msgtype: 'm.image',
            ...(input.data !== undefined ? { data: input.data } : {}),
            ...(input.url !== undefined ? { src: input.url } : {}),
            ...(input.filename !== undefined ? { filename: input.filename } : {}),
            ...(input.mime !== undefined ? { type: input.mime } : {}),
          },
        ],
      },
    ])
  }

  /** 编辑一条消息（仅文本/富文本），返回编辑事件 id。 */
  async editMessage(eventId: string, input: RoomMessageInput): Promise<string> {
    const content = buildTextContent(input)
    const edit: Record<string, unknown> = {
      ...content,
      body: `* ${String(content.body ?? input.text)}`,
      'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
      'm.new_content': content,
    }
    return this.sendOrThrow([{ content: edit }])
  }

  redact(eventId: string, reason?: string): Promise<string> {
    return this.client.sender.redact(this.roomId, eventId, reason)
  }

  react(eventId: string, key: string): Promise<string> {
    return this.client.sender.react(this.roomId, eventId, key)
  }

  /** Matrix 没有取消表态接口，只能撤回自己发的相同 key 的 m.reaction。 */
  unreact(eventId: string, key: string): Promise<string | undefined> {
    return this.client.sender.unreact(this.roomId, eventId, key)
  }

  messages(query: MessageQuery = {}): Promise<MessagePage> {
    return this.client.messages(this.roomId, query)
  }

  message(eventId: string): Promise<RawRoomMessageEvent> {
    return this.client.fetchEvent(this.roomId, eventId)
  }

  members(): Promise<MemberSnapshot[]> {
    return this.client.rooms.getMembers(this.roomId)
  }

  member(userId: string): Promise<MemberSnapshot | undefined> {
    return this.client.rooms.getMember(this.roomId, userId)
  }

  powerLevels(): Promise<PowerLevels> {
    return this.client.rooms.getPowerLevels(this.roomId)
  }

  snapshot(): Promise<RoomSnapshot> {
    return this.client.rooms.getRoomSnapshot(this.roomId)
  }

  isDirect(): boolean {
    return this.client.dms.isDirect(this.roomId)
  }

  isSpace(): Promise<boolean> {
    return this.client.rooms.isSpace(this.roomId)
  }

  spaceChildren(): Promise<SpaceChildSnapshot[]> {
    return this.client.rooms.getSpaceChildren(this.roomId)
  }

  /** MSC2545：当前房间状态里定义的图片包。 */
  imagePacks(): Promise<RoomImagePack[]> {
    return this.client.rooms.getImagePacks(this.roomId)
  }

  /** MSC2545：按规范优先级可用的图片包（账号数据 + 当前房间）。 */
  availableImagePacks(): Promise<RoomImagePack[]> {
    return this.client.getImagePacks(this.roomId)
  }

  imagePack(stateKey = ''): Promise<ImagePackContent | undefined> {
    return this.client.rooms.getImagePack(this.roomId, stateKey)
  }

  sendState(eventType: string, stateKey: string, content: Record<string, unknown>): Promise<string> {
    return this.client.sendStateEvent(this.roomId, eventType, stateKey, content)
  }

  lookupQuote(content: RoomMessageContent): Promise<QuoteLookupResult | undefined> {
    return this.client.lookupQuote(this.roomId, content)
  }

  /** 接受邀请并加入（消费邀请元信息、登记 m.direct）。 */
  acceptInvite(): Promise<string> {
    return this.client.acceptInvite(this.roomId)
  }

  declineInvite(reason?: string): Promise<void> {
    return this.client.declineInvite(this.roomId, reason)
  }

  join(via?: string[]): Promise<string> {
    return this.client.join(this.roomId, via)
  }

  leave(reason?: string): Promise<void> {
    return this.client.leave(this.roomId, reason)
  }

  invite(userId: string): Promise<void> {
    return this.client.invite(this.roomId, userId)
  }

  kick(userId: string, reason?: string): Promise<void> {
    return this.client.kick(this.roomId, userId, reason)
  }

  ban(userId: string, reason?: string): Promise<void> {
    return this.client.ban(this.roomId, userId, reason)
  }

  unban(userId: string): Promise<void> {
    return this.client.unban(this.roomId, userId)
  }

  setPowerLevel(userId: string, level: number): Promise<void> {
    return this.client.setPowerLevel(this.roomId, userId, level)
  }

  private async sendOrThrow(events: OutboundEvent[]): Promise<string> {
    const result = await this.client.sender.sendEvents(this.roomId, events)
    if (result.errors.length) {
      throw result.errors.length === 1 ? result.errors[0] : new AggregateError(result.errors)
    }
    return result.ids[0] ?? ''
  }
}

function mentionsContent(input: RoomMessageInput): Record<string, unknown> | undefined {
  const { mentions = [], mentionRoom = false } = input
  if (!mentions.length && !mentionRoom) return undefined
  const content: Record<string, unknown> = {}
  if (mentions.length) content.user_ids = mentions
  if (mentionRoom) content.room = true
  return content
}

function prepareProfile(raw: PerMessageProfile | undefined): PerMessageProfile | undefined {
  if (!raw) return undefined
  const profile = msc4144.normalizePerMessageProfile(raw)
  if (!profile) throw new Error('invalid per-message profile id')
  return profile
}

function profileContent(profile: PerMessageProfile, usedFallback: boolean): Record<string, unknown> {
  return {
    id: profile.id,
    ...(profile.displayname ? { displayname: profile.displayname } : {}),
    ...(profile.avatar_url !== undefined ? { avatar_url: profile.avatar_url } : {}),
    ...(usedFallback && profile.displayname ? { has_fallback: true } : {}),
  }
}

function escapeProfileHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

function buildTextContent(input: RoomMessageInput, replyTo?: string): Record<string, unknown> {
  const profile = prepareProfile(input.profile)
  const fallback = Boolean(profile?.displayname)
  const body = fallback ? `${profile!.displayname}: ${input.text}` : input.text
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body,
  }
  if (input.formattedText) {
    content.format = 'org.matrix.custom.html'
    content.formatted_body = fallback
      ? `<strong data-mx-profile-fallback>${escapeProfileHtml(profile!.displayname!)}: </strong>${input.formattedText}`
      : input.formattedText
  }
  const mentions = mentionsContent(input)
  if (mentions) content['m.mentions'] = mentions
  if (input.extra) Object.assign(content, input.extra)
  if (profile) content[PER_MESSAGE_PROFILE] = profileContent(profile, fallback)
  return withReply(content, replyTo)
}

function withReply(content: Record<string, unknown>, replyTo?: string): Record<string, unknown> {
  if (!replyTo) return content
  return {
    ...content,
    'm.relates_to': { 'm.in_reply_to': { event_id: replyTo } },
  }
}

export type { MatrixEvent, RoomMemberContent }
