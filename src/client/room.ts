import type {
  MatrixEvent,
  MemberSnapshot,
  OutboundEvent,
  PowerLevels,
  RawRoomMessageEvent,
  RoomMemberContent,
  RoomMessageContent,
  RoomSnapshot,
  SpaceChildSnapshot,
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
    const content = withReply({ msgtype }, input.replyTo)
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

  /** 编辑一条消息（仅文本/富文本），返回编辑事件 id。 */
  async editMessage(eventId: string, input: RoomMessageInput): Promise<string> {
    const content = buildTextContent(input)
    const edit: Record<string, unknown> = {
      ...content,
      body: `* ${input.text}`,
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

function buildTextContent(input: RoomMessageInput, replyTo?: string): Record<string, unknown> {
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body: input.text,
  }
  if (input.formattedText) {
    content.format = 'org.matrix.custom.html'
    content.formatted_body = input.formattedText
  }
  const mentions = mentionsContent(input)
  if (mentions) content['m.mentions'] = mentions
  if (input.extra) Object.assign(content, input.extra)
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
