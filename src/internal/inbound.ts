import { h, segment, type Universal } from '@satorijs/core'

import {
  GALLERY_MSGTYPE,
  GALLERY_STABLE_MSGTYPE,
  type MatrixEvent,
  type MemberSnapshot,
  type RawRoomMessageEvent,
  type ReactionContent,
  type RedactionContent,
  type RoomMemberContent,
  type RoomMessageContent,
  type RoomSnapshot,
} from '../client/events.ts'
import { readCommandBlock, renderCommandArguments } from './commands.ts'
import { DM_GUILD_ID, HTML_FORMAT } from './constants.ts'
import { escapeHtml, msgtypeToSegment } from './elements.ts'
import { buildDmGuild, buildGuild, buildMember, buildUser, type EntityContext } from './entities.ts'
import { parseFormattedBody } from './html.ts'

export interface InboundContext {
  selfUserId: string
  roomId: string
  event: MatrixEvent<any>
  room: RoomSnapshot
  senderMember?: MemberSnapshot
  targetMember?: MemberSnapshot
  isDirect: boolean
  mediaUrl?: (mxc?: string) => string | undefined
  isBot?: (userId: string) => boolean
  /** 已经解析好的被引用消息（解析失败时是 fallback quote） */
  quoted?: Universal.Message
  now?: number
}

export interface InboundDraft {
  type: string
  content?: string
  message?: Universal.Message
  guild?: Universal.Guild
  member?: Universal.GuildMember
  user?: Universal.User
  userId?: string
  operatorId?: string
  messageId?: string
  timestamp: number
  guildId?: string
  channelId?: string
  isDirect?: boolean
}

function entityContext(ctx: Pick<InboundContext, 'mediaUrl' | 'isBot'>, powerLevel?: number): EntityContext {
  return {
    ...(ctx.mediaUrl ? { resolveMediaUrl: ctx.mediaUrl } : {}),
    ...(ctx.isBot ? { isBot: ctx.isBot } : {}),
    ...(powerLevel !== undefined ? { powerLevel } : {}),
  }
}

function baseDraft(ctx: InboundContext): InboundDraft {
  const timestamp = ctx.event.origin_server_ts || ctx.now || Date.now()
  const entities = entityContext(ctx)
  const draft: InboundDraft = {
    type: '',
    timestamp,
    channelId: ctx.roomId,
    isDirect: ctx.isDirect,
    guildId: ctx.isDirect ? DM_GUILD_ID : ctx.roomId,
    guild: ctx.isDirect ? buildDmGuild() : buildGuild(ctx.room, entities),
    userId: ctx.event.sender,
    ...(ctx.event.event_id ? { messageId: ctx.event.event_id } : {}),
  }
  if (ctx.senderMember) {
    const member = buildMember(ctx.senderMember, entities)
    draft.member = member
    draft.user = member.user
  } else {
    draft.user = buildUser(ctx.event.sender, {}, entities)
  }
  return draft
}

function mediaElement(
  msgtype: string,
  content: RoomMessageContent,
  mediaUrl?: (mxc?: string) => string | undefined,
): string | undefined {
  const url = content.file ? undefined : content.url
  if (!url) return content.body ? segment.escape(content.body) : undefined
  const resolved = mediaUrl?.(url) ?? url
  const type = msgtypeToSegment(msgtype)
  const attrs = [
    `src="${escapeHtml(resolved)}"`,
    content.filename ? `filename="${escapeHtml(content.filename)}"` : '',
    content.info?.mimetype ? `type="${escapeHtml(content.info.mimetype)}"` : '',
    content.info?.size ? `size="${escapeHtml(String(content.info.size))}"` : '',
    content.info?.duration ? `duration="${escapeHtml(String(content.info.duration))}"` : '',
  ].filter(Boolean)
  return `<${type} ${attrs.join(' ')}/>`
}

export interface MessageDecodeContext {
  mediaUrl?: (mxc?: string) => string | undefined
  isBot?: (userId: string) => boolean
  member?: MemberSnapshot
}

/** Matrix 消息内容 → Satori 元素标记字符串（纯函数）。 */
export function decodeMessageContent(
  content: RoomMessageContent,
  ctx: { mediaUrl?: (mxc?: string) => string | undefined } = {},
): string | undefined {
  if (!content || typeof content !== 'object') return undefined
  switch (content.msgtype) {
    case 'm.text':
    case 'm.notice':
    case 'm.emote': {
      if (content.format === HTML_FORMAT && content.formatted_body) {
        return parseFormattedBody(content.formatted_body, {
          ...(ctx.mediaUrl ? { resolveMediaUrl: ctx.mediaUrl } : {}),
        })
      }
      const body = segment.escape(content.body ?? '')
      return content.msgtype === 'm.emote' ? `<i>${body}</i>` : body
    }
    case 'm.image':
    case 'm.file':
    case 'm.audio':
    case 'm.video':
      return mediaElement(content.msgtype, content, ctx.mediaUrl)
    case GALLERY_MSGTYPE:
    case GALLERY_STABLE_MSGTYPE: {
      // MSC4274：caption（可富文本）+ 每项按 itemtype 解码为媒体元素
      const parts: string[] = []
      if (content.format === HTML_FORMAT && content.formatted_body) {
        parts.push(
          parseFormattedBody(content.formatted_body, {
            ...(ctx.mediaUrl ? { resolveMediaUrl: ctx.mediaUrl } : {}),
          }),
        )
      } else if (content.body?.trim()) {
        parts.push(segment.escape(content.body ?? ''))
      }
      for (const item of Array.isArray(content.itemtypes) ? content.itemtypes : []) {
        if (!item || typeof item !== 'object') continue
        const itemtype = (item as { itemtype?: unknown }).itemtype
        if (typeof itemtype !== 'string') continue
        const segmentType = msgtypeToSegment(itemtype)
        if (segmentType === 'file' && itemtype !== 'm.file') continue
        const media = mediaElement(itemtype, item as unknown as RoomMessageContent, ctx.mediaUrl)
        if (media) parts.push(media)
      }
      return parts.join('') || undefined
    }
    default:
      return undefined
  }
}

export function buildQuotedMessage(
  event: RawRoomMessageEvent,
  ctx: MessageDecodeContext = {},
): Universal.Message | undefined {
  const rawContent = event.content
  const effective = rawContent?.['m.new_content'] ? { ...rawContent, ...rawContent['m.new_content'] } : rawContent
  const decoded = decodeMessageContent(effective, ctx)
  if (decoded === undefined) return undefined
  const entities: EntityContext = {
    ...(ctx.mediaUrl ? { resolveMediaUrl: ctx.mediaUrl } : {}),
    ...(ctx.isBot ? { isBot: ctx.isBot } : {}),
  }
  const user = ctx.member ? buildMember(ctx.member, entities).user : buildUser(event.sender, {}, entities)
  return {
    id: event.event_id,
    content: decoded,
    elements: h.parse(decoded),
    timestamp: event.origin_server_ts,
    user,
  }
}

export function buildFallbackQuote(messageId: string, userId?: string): Universal.Message {
  return {
    id: messageId,
    ...(userId ? { user: { id: userId, name: userId } } : {}),
  }
}

function messageDraft(
  ctx: InboundContext,
  draft: InboundDraft,
  decoded: string,
  messageId: string,
  withQuote: boolean,
): InboundDraft {
  const entities = entityContext(ctx)
  const user = ctx.senderMember
    ? buildMember(ctx.senderMember, entities).user
    : buildUser(ctx.event.sender, {}, entities)
  draft.messageId = messageId
  draft.message = {
    id: messageId,
    content: decoded,
    elements: h.parse(decoded),
    timestamp: draft.timestamp,
    user,
    ...(withQuote && ctx.quoted ? { quote: ctx.quoted } : {}),
  }
  return draft
}

/** Matrix 房间事件 + 已取齐的上下文 → Satori 会话草稿（纯函数，不发起网络请求）。 */
export function translateEvent(ctx: InboundContext): InboundDraft | undefined {
  const event = ctx.event
  const draft = baseDraft(ctx)

  if (
    ctx.room.isSpace &&
    (event.type === 'm.room.message' || event.type === 'm.room.redaction' || event.type === 'm.reaction')
  ) {
    return undefined
  }

  switch (event.type) {
    case 'm.room.message': {
      if (event.sender === ctx.selfUserId) return undefined
      const content = (event.content ?? {}) as RoomMessageContent

      const command = readCommandBlock(content as Record<string, any>)
      if (command) {
        const mentioned = content['m.mentions']?.user_ids
        // 明显 @ 了别人就不要抢这条命令
        if (mentioned?.length && !mentioned.includes(ctx.selfUserId)) return undefined
        const markup =
          `<at id="${escapeHtml(ctx.selfUserId)}"/> ${command.command} ${renderCommandArguments(command.arguments)}`.trim()
        draft.type = 'message'
        return messageDraft(ctx, draft, markup, event.event_id, true)
      }

      const relates = content['m.relates_to']
      const replacing = relates?.rel_type === 'm.replace' ? relates.event_id : undefined
      const effective = replacing ? { ...content, ...(content['m.new_content'] ?? {}) } : content
      const decoded = decodeMessageContent(effective, { mediaUrl: ctx.mediaUrl })
      if (decoded === undefined) return undefined
      draft.type = replacing ? 'message-updated' : 'message'
      return messageDraft(ctx, draft, decoded, replacing ?? event.event_id, !replacing)
    }

    case 'm.room.redaction': {
      if (event.sender === ctx.selfUserId) return undefined
      const content = (event.content ?? {}) as RedactionContent & { redacts?: string }
      draft.type = 'message-deleted'
      draft.messageId = event.redacts ?? content.redacts ?? event.event_id
      draft.content = content.reason ?? ''
      return draft
    }

    case 'm.reaction': {
      if (event.sender === ctx.selfUserId) return undefined
      const content = (event.content ?? {}) as ReactionContent
      const relates = content['m.relates_to']
      if (relates?.rel_type !== 'm.annotation' || !relates.event_id) return undefined
      draft.type = 'reaction-added'
      draft.messageId = relates.event_id
      draft.content = relates.key
      return draft
    }

    case 'm.room.member': {
      const content = (event.content ?? {}) as RoomMemberContent
      const targetId = event.state_key
      if (!targetId || targetId === ctx.selfUserId) return undefined
      if (!content.membership) return undefined
      const timestamp = draft.timestamp
      const entities = entityContext(ctx)
      const targetMember: MemberSnapshot = ctx.targetMember ?? {
        userId: targetId,
        membership: content.membership,
        ...(content.displayname ? { displayname: content.displayname } : {}),
        ...(content.avatar_url ? { avatarUrl: content.avatar_url } : {}),
      }
      const member = buildMember(targetMember, entities)
      draft.member = member
      draft.user = member.user
      draft.userId = targetId
      draft.operatorId = event.sender
      draft.content = content.reason ?? ''
      draft.timestamp = timestamp
      if (content.membership === 'invite') draft.type = 'guild-member-request'
      else if (content.membership === 'join') draft.type = 'guild-member-added'
      else if (content.membership === 'leave' || content.membership === 'ban') draft.type = 'guild-member-removed'
      else return undefined
      return draft
    }

    case 'm.room.name':
    case 'm.room.topic':
    case 'm.room.avatar':
    case 'm.room.create':
    case 'm.room.power_levels':
    case 'm.room.join_rules':
    case 'm.space.child': {
      draft.type = 'guild-updated'
      draft.guildId = ctx.isDirect ? DM_GUILD_ID : ctx.roomId
      draft.guild = ctx.isDirect ? buildDmGuild() : buildGuild(ctx.room, entityContext(ctx))
      return draft
    }

    default:
      return undefined
  }
}

export function translateInvite(
  roomId: string,
  event: MatrixEvent<RoomMemberContent>,
  _selfUserId: string,
  now = Date.now(),
): InboundDraft {
  const timestamp = event.origin_server_ts || now
  const sender = event.sender || ''
  const entities: EntityContext = {}
  return {
    type: 'guild-request',
    timestamp,
    guildId: roomId,
    channelId: roomId,
    userId: sender,
    messageId: roomId,
    content: event.content?.reason ?? '',
    guild: { id: roomId, name: roomId },
    user: buildUser(sender, {}, entities),
    ...(sender ? { operatorId: sender } : {}),
  }
}

export function translateMyMembership(
  roomId: string,
  event: MatrixEvent<any> | undefined,
  selfUserId: string,
  membership: string,
  prevMembership: string | undefined,
  now = Date.now(),
): InboundDraft | undefined {
  if (membership === 'join' && prevMembership !== 'join') {
    return {
      type: 'guild-added',
      timestamp: event?.origin_server_ts || now,
      guildId: roomId,
      channelId: roomId,
      userId: event?.sender || selfUserId,
      guild: { id: roomId, name: roomId },
      ...(event?.event_id ? { messageId: event.event_id } : {}),
    }
  }
  if ((membership === 'leave' || membership === 'ban') && (prevMembership === 'join' || prevMembership === undefined)) {
    return {
      type: 'guild-deleted',
      timestamp: event?.origin_server_ts || now,
      guildId: roomId,
      channelId: roomId,
      userId: event?.sender || selfUserId,
      guild: { id: roomId, name: roomId },
      ...(event?.event_id ? { messageId: event.event_id } : {}),
    }
  }
  return undefined
}
