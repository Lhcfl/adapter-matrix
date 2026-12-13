import { segment, Universal, type Context } from '@satorijs/core'
import { parse, SyntaxKind } from 'html5parser'
import type { INode, ITag } from 'html5parser'

import type { MatrixBot } from './bot.ts'
import { readCommandBlock, renderCommandArguments } from './msc4391.ts'
import { msgtypeToSegment } from './renderer.ts'
import type {
  MatrixEvent,
  Profile,
  ReactionContent,
  RedactionContent,
  RoomAvatarContent,
  RoomCreateContent,
  RoomMemberContent,
  RoomMessageContent,
  RoomNameContent,
  RoomTopicContent,
} from './types.ts'

export const DIRECT_ROOM_TYPE = 'm.direct'

export function decodeUser<C extends Context>(bot: MatrixBot<C>, userId: string, profile: Profile = {}): Universal.User {
  return {
    id: userId,
    name: profile.displayname || userId,
    nick: profile.displayname,
    avatar: bot.connection.mediaUrl(profile.avatar_url),
    isBot: bot.ctx.bots.some((other) => other.userId === userId),
  }
}

export function decodeGuild<C extends Context>(bot: MatrixBot<C>, roomId: string, name?: string, avatar?: string): Universal.Guild {
  return {
    id: roomId,
    name: name || roomId,
    avatar: bot.connection.mediaUrl(avatar),
  }
}

export function decodeChannel<C extends Context>(bot: MatrixBot<C>, roomId: string, name?: string): Universal.Channel {
  return {
    id: roomId,
    name: name || roomId,
    type: bot.connection.isDirect(roomId) ? Universal.Channel.Type.DIRECT : Universal.Channel.Type.TEXT,
  }
}

export function decodeMember<C extends Context>(bot: MatrixBot<C>, userId: string, content: RoomMemberContent): Universal.GuildMember {
  return {
    user: decodeUser(bot, userId, content),
    name: content.displayname || userId,
    nick: content.displayname,
    avatar: bot.connection.mediaUrl(content.avatar_url),
  }
}

export function getRelation(content: RoomMessageContent, type: string) {
  const relates = content['m.relates_to']
  if (!relates || relates.rel_type !== type) return
  return relates.event_id
}

/** 把 Matrix 的 rich reply / formatted_body 转换成 Satori 元素字符串。 */
export function decodeMessageContent<C extends Context>(bot: MatrixBot<C>, content: RoomMessageContent): string | undefined {
  // 注意：被引用的消息不放内容里，而是由 decodeMessage 填到 message.quote，
  // 否则 `<quote/>` 会排在 session.content 最前面，命令匹配会失败。
  switch (content.msgtype) {
    case 'm.text':
    case 'm.notice':
    case 'm.emote': {
      const body = content.msgtype === 'm.emote' ? `<i>${content.body}</i>` : undefined
      const parsed = content.format === 'org.matrix.custom.html' && content.formatted_body
        ? parseFormattedBody(bot, content.formatted_body)
        : segment.escape(content.body ?? '')
      // m.emote 的 body 是 "* nick text"，没有 formatted_body 时保留原文
      return body && !content.formatted_body ? body : parsed
    }
    case 'm.image':
    case 'm.file':
    case 'm.audio':
    case 'm.video': {
      const url = decryptableUrl(content)
      if (!url) {
        return segment.escape(content.body ?? '')
      }
      const type = msgtypeToSegment(content.msgtype)
      const attrs = [
        `src="${bot.connection.mediaUrl(url)}"`,
        content.filename ? `filename="${segment.escape(content.filename)}"` : '',
        content.info?.mimetype ? `type="${content.info.mimetype}"` : '',
        content.info?.size ? `size="${content.info.size}"` : '',
        content.info?.duration ? `duration="${content.info.duration}"` : '',
      ].filter(Boolean)
      return `<${type} ${attrs.join(' ')}/>`
    }
    default:
      return undefined
  }
}

/**
 * 在被引用事件取不到时，从回复消息自身推断被回复者：
 * 1. 富回复的 fallback：正文第一行 `> <@user:server> ...`
 * 2. `m.mentions` 里唯一的那个人
 */
export function guessQuotedUserId(content: RoomMessageContent): string | undefined {
  const fallback = content.body?.match(/^>\s*<(@[^>\s]+)>/)
  if (fallback?.[1]) return fallback[1]
  const mentioned = content['m.mentions']?.user_ids?.filter(Boolean) ?? []
  if (mentioned.length === 1) return mentioned[0]
  return
}

/**
 * 解析 `m.in_reply_to` 指向的消息。
 * 取不到时（可见性等问题会 404）退化成 id + 猜测的发送者，避免依赖 quote 的功能整体失效。
 */
export async function resolveQuote<C extends Context>(
  bot: MatrixBot<C>,
  roomId: string,
  content: RoomMessageContent,
): Promise<Universal.Message | undefined> {
  const replyEventId = content['m.relates_to']?.['m.in_reply_to']?.event_id
  if (!replyEventId) return
  try {
    return await bot.getMessage(roomId, replyEventId)
  } catch (error: any) {
    bot.logger.warn(
      'failed to fetch quoted event %s in %s: %s',
      replyEventId, roomId, error?.errcode ?? error?.message ?? error,
    )
    const userId = guessQuotedUserId(content)
    return { id: replyEventId, user: userId ? { id: userId } : undefined }
  }
}

function decryptableUrl(content: RoomMessageContent): string | undefined {
  // 加密附件（content.file）需要 matrix-sdk-crypto 才能解密，当前 adapter 不做 E2EE。
  if (content.file) return undefined
  return content.url
}

export async function decodeMessage<C extends Context>(
  bot: MatrixBot<C>,
  event: MatrixEvent<RoomMessageContent>,
  message: Universal.Message = {},
  payload: Universal.MessageLike = message,
): Promise<Universal.Message | undefined> {
  const canDecrypt = !event.content?.['m.new_content']
  const content = event.content?.['m.new_content'] ?? event.content
  const decoded = decodeMessageContent(bot, content)
  if (decoded === undefined) return

  message.id = event.event_id
  message.content = decoded
  message.elements ??= segment.parse(decoded || '')
  if (canDecrypt) {
    message.quote = await resolveQuote(bot, event.room_id, content)
  }

  // 即使只是被引用的消息（getMessage），也要带上发送者和时间
  message.timestamp = event.origin_server_ts
  // 调用方（session）可能已经带了 displayname，别用只有 id 的对象盖掉
  message.user = payload?.user?.id === event.sender ? payload.user : { id: event.sender }
  if (!payload) return message
  payload.timestamp = event.origin_server_ts
  payload.user ??= { id: event.sender }
  message.user = payload.user
  return message
}

export async function dispatchEvent<C extends Context>(
  bot: MatrixBot<C>,
  roomId: string,
  event: MatrixEvent<any>,
  onSession?: (session: BotSession<C>, event: MatrixEvent<any>) => void,
) {
  // Matrix 的 sync timeline 事件没有 room_id 字段，必须用分发时的 roomId 补齐，
  // 否则后续 getMessage(roomId, ...) 会变成 undefined。
  const normalized = { ...event, room_id: roomId }
  const session = await decodeSession(bot, roomId, normalized)
  if (!session) return
  session.setInternal('matrix', normalized)
  onSession?.(session, normalized)
  bot.dispatch(session)
}

/** 返回类型要和 bot.session() 一致，否则 bot.dispatch() 过不了类型检查 */
type BotSession<C extends Context> = C[typeof Context.session]

export async function decodeSession<C extends Context>(
  bot: MatrixBot<C>,
  roomId: string,
  event: MatrixEvent<any>,
): Promise<BotSession<C> | undefined> {
  if (event.sender === bot.userId) return
  // 同步事件缺 room_id，这里兜一层，避免直接调用时拿不到
  if (event.room_id !== roomId) event = { ...event, room_id: roomId }

  const session = bot.session()
  session.timestamp = event.origin_server_ts
  session.userId = event.sender
  session.channelId = roomId
  session.messageId = event.event_id
  session.isDirect = bot.connection.isDirect(roomId)
  if (!session.isDirect) session.guildId = roomId

  // 把发送者挂到 event.user / event.member：koishi 的 session.author / session.username
  // 都靠这两个字段取显示名，否则会一路回落到 userId。
  // 成员信息带缓存，同一房间每分钟最多拉一次 /state。
  const member = await bot.resolveMember(roomId, event.sender)
  if (member) {
    session.event.member = decodeMember(bot, event.sender, member)
    session.event.user = session.event.member.user
  } else {
    session.event.user = decodeUser(bot, event.sender)
  }

  const roomName = async () => {
    const content = (await bot.connection.stateEvent(roomId, 'm.room.name')) as RoomNameContent | undefined
    return content?.name
  }

  switch (event.type) {
    case 'm.room.message': {
      const content = event.content as RoomMessageContent

      // MSC4391：客户端可以直接把「命令 + 已解析参数」作为 JSON 发过来
      const command = readCommandBlock(content)
      if (command) {
        const mentioned = content['m.mentions']?.user_ids
        // 明显 @ 了别人就不要抢这条命令
        if (mentioned?.length && !mentioned.includes(bot.userId)) return
        session.type = 'message'
        session.event.message = {}
        // 用 @提及 形式合成内容，这样无论 koishi 配置了什么前缀都能匹配
        session.content = `<at id="${bot.userId}"/> ${command.command} ${renderCommandArguments(command.arguments)}`.trim()
        session.event.message.id = event.event_id
        session.event.message.timestamp = event.origin_server_ts
        session.event.message.user = { id: event.sender }
        // 命令块同样可以是对某条消息的回复（/act 就依赖这个）
        session.event.message.quote = await resolveQuote(bot, roomId, content)
        break
      }

      const replacing = getRelation(content, 'm.replace')
      session.type = replacing ? 'message-updated' : 'message'
      const message = (session.event.message = {})
      const decoded = await decodeMessage(bot, { ...event, content: replacing ? { ...content, ...content['m.new_content'] } : content }, message, session.event)
      if (!decoded) return
      if (replacing) session.messageId = replacing
      break
    }
    case 'm.room.redaction': {
      session.type = 'message-deleted'
      session.messageId = event.redacts ?? event.content?.redacts
      session.content = (event.content as RedactionContent)?.reason ?? ''
      break
    }
    case 'm.reaction': {
      const content = event.content as ReactionContent
      session.type = 'reaction-added'
      session.messageId = content['m.relates_to'].event_id
      session.content = content['m.relates_to'].key
      break
    }
    case 'm.room.member': {
      const content = event.content as RoomMemberContent
      const targetId = event.state_key!
      // 成员信息变了，缓存作废
      bot.invalidateMembers(roomId)
      // Satori 约定：member 事件的 userId 是目标用户，operatorId 是操作者
      session.userId = targetId
      session.operatorId = event.sender
      session.content = content.reason ?? ''
      if (content.displayname) session.event.member = decodeMember(bot, targetId, content)
      if (content.membership === 'invite' && targetId !== bot.userId) {
        // 别人被邀请进房间，不构成对 bot 的请求
        session.type = 'guild-member-request'
      } else if (content.membership === 'join') {
        session.type = 'guild-member-added'
      } else if (content.membership === 'leave' || content.membership === 'ban') {
        session.type = 'guild-member-removed'
      } else {
        return
      }
      break
    }
    case 'm.room.name':
    case 'm.room.topic':
    case 'm.room.avatar':
    case 'm.room.create':
    case 'm.room.power_levels':
    case 'm.room.join_rules': {
      session.type = 'guild-updated'
      const name = await roomName()
      if (name) session.event.guild = { id: roomId, name }
      break
    }
    case 'm.room.encrypted':
      bot.logger.debug('ignoring encrypted event in %s (E2EE not supported)', roomId)
      return
    default:
      return
  }

  return session
}

export function decodeInvite<C extends Context>(bot: MatrixBot<C>, roomId: string, event: MatrixEvent<RoomMemberContent>): BotSession<C> {
  const session = bot.session()
  session.type = 'guild-request'
  session.guildId = roomId
  session.channelId = roomId
  session.userId = event.sender
  session.messageId = roomId
  session.timestamp = event.origin_server_ts
  session.content = event.content.reason ?? ''
  session.event.guild = { id: roomId, name: roomId }
  return session
}

// #region formatted_body

export function parseFormattedBody<C extends Context>(bot: MatrixBot<C>, html: string): string {
  let result = ''

  function selfClosing(type: string, attrs: Record<string, string | undefined>) {
    result += `<${type}${renderAttrs(attrs)}/>`
  }

  function wrap(type: string, attrs: Record<string, string | undefined>, body?: INode[] | null) {
    result += `<${type}${renderAttrs(attrs)}>`
    visit(body)
    result += `</${type}>`
  }

  function renderAttrs(attrs: Record<string, string | undefined>) {
    return Object.entries(attrs)
      .filter((entry): entry is [string, string] => !!entry[1])
      .map(([key, value]) => ` ${key}="${segment.escape(value)}"`)
      .join('')
  }

  function visit(nodes?: INode[] | null) {
    if (!nodes) return
    // 注意：这里不能直接 return，否则会跳出整个 visit 循环
    for (const node of nodes) visitNode(node)
  }

  function visitNode(node: INode) {
    if (node.type === SyntaxKind.Text) {
      result += segment.escape(decodeEntities(node.value))
      return
    }

    const tag = node as ITag
    const name = tag.name?.toLowerCase()
    const attr = (key: string) => tag.attributeMap?.[key]?.value?.value

    switch (name) {
      case 'b':
      case 'strong':
        return wrap('b', {}, tag.body)
      case 'i':
      case 'em':
        return wrap('i', {}, tag.body)
      case 'u':
        return wrap('u', {}, tag.body)
      case 's':
      case 'del':
      case 'strike':
        return wrap('s', {}, tag.body)
      case 'code':
        return wrap('code', {}, tag.body)
      case 'sup':
        return wrap('sup', {}, tag.body)
      case 'sub':
        return wrap('sub', {}, tag.body)
      case 'pre':
        return wrap('pre', { lang: attr('class')?.replace(/^language-/, '') }, tag.body)
      case 'a': {
        const href = attr('href') ?? ''
        if (href.startsWith('https://matrix.to/#/@')) {
          const id = href.slice('https://matrix.to/#/'.length)
          return selfClosing('at', { id, name: textContent(tag.body) || id })
        }
        if (href.startsWith('https://matrix.to/#/#')) {
          const id = href.slice('https://matrix.to/#/'.length)
          return selfClosing('sharp', { id, name: textContent(tag.body) || id })
        }
        return wrap('a', { href }, tag.body)
      }
      case 'img': {
        const src = attr('src')
        const alt = attr('alt')
        if (!src) {
          if (alt) result += segment.escape(alt)
          return
        }
        if (src.startsWith('mxc://')) {
          return selfClosing('img', { src: bot.connection.mediaUrl(src), alt })
        }
        if (/^(data|https?):/.test(src)) return selfClosing('img', { src, alt })
        return
      }
      case 'blockquote':
        result += '> '
        return visit(tag.body)
      case 'br':
        result += '\n'
        return
      case 'hr':
        result += '\n\n'
        return
      case 'li':
        visit(tag.body)
        result += '\n'
        return
      case 'mx-reply':
        // 富回复的引用块，已经由 m.relates_to 表达
        return
      case 'script':
      case 'style':
        return
      default:
        return visit(tag.body)
    }
  }

  visit(parse(html, { setAttributeMap: true }))
  return result
}

function textContent(nodes?: INode[] | null): string {
  if (!nodes) return ''
  let result = ''
  for (const node of nodes) {
    if (node.type === SyntaxKind.Text) result += decodeEntities(node.value)
    else result += textContent((node as ITag).body)
  }
  return result.trim()
}

const entities: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (source, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16))
    }
    if (entity.startsWith('#')) {
      return String.fromCodePoint(parseInt(entity.slice(1), 10))
    }
    return entities[entity] ?? source
  })
}

// #endregion
