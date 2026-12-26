import type { segment } from '@satorijs/core'

import {
  GALLERY_MSGTYPE,
  type OutboundEvent,
  type OutboundMedia,
  PER_MESSAGE_PROFILE,
  type PerMessageProfile,
} from '../client/events.ts'
import { msc4144 } from '../msc/msc4144.ts'
import { ElementsRenderer, escapeHtml } from './elements.ts'

export interface OutboundOptions {
  replyTo?: string
  editOf?: string
  /** MSC4144 per-message profile；兼容 perMessageProfile 写法 */
  profile?: PerMessageProfile
  perMessageProfile?: PerMessageProfile
}

interface RenderedText {
  body: string
  html?: string
  mentions: string[]
  mentionRoom: boolean
}

/**
 * Satori 元素树 → 待发送的 Matrix 事件列表（纯函数）。
 * 翻译到 m.room.message 的 content 为止；sender 只负责上传媒体（mxc）并发送。
 */
export function planMessage(elements: segment[], options: OutboundOptions = {}): OutboundEvent[] {
  const renderer = new ElementsRenderer()
  renderer.render(elements)
  const rendered = renderer.result()
  const replyTo = options.replyTo ?? rendered.replyTo
  const rawProfile = options.profile ?? options.perMessageProfile
  const profile = rawProfile ? msc4144.normalizePerMessageProfile(rawProfile) : undefined
  if (rawProfile && !profile) throw new Error('invalid per-message profile id')

  if (options.editOf && rendered.media.length) {
    throw new Error("can't edit a message into a media message")
  }
  if (options.editOf && !rendered.body.trim()) {
    throw new Error('edit message requires text content')
  }

  const events: OutboundEvent[] = []
  const hasText = rendered.body.trim().length > 0
  if (hasText && rendered.media.length === 0) {
    const text: RenderedText = {
      body: rendered.body,
      ...(rendered.html ? { html: rendered.html } : {}),
      mentions: rendered.mentions,
      mentionRoom: rendered.mentionRoom,
    }
    if (options.editOf) {
      events.push({ content: buildEditContent(text, options.editOf, profile) })
    } else {
      events.push({ content: buildTextContent(text, replyTo, profile) })
    }
  }

  if (rendered.media.length >= 2) {
    // MSC4274：多条媒体合成单个 m.gallery 事件；文本部分成为整组 caption
    const content: Record<string, unknown> = {
      msgtype: GALLERY_MSGTYPE,
      itemtypes: rendered.media.map((media) => galleryItem(media)),
    }
    if (hasText) {
      const fallback = Boolean(profile?.displayname)
      content.body = fallback ? `${profile!.displayname}: ${rendered.body.trim()}` : rendered.body.trim()
      if (rendered.html) {
        content.format = 'org.matrix.custom.html'
        content.formatted_body = fallback
          ? `<strong data-mx-profile-fallback>${escapeHtml(profile!.displayname!)}: </strong>${rendered.html.trim()}`
          : rendered.html.trim()
      }
      const mentions = mentionsContent({
        body: rendered.body,
        mentions: rendered.mentions,
        mentionRoom: rendered.mentionRoom,
      })
      if (mentions) content['m.mentions'] = mentions
      if (profile) content[PER_MESSAGE_PROFILE] = profileContent(profile, fallback)
    } else if (profile) {
      // gallery 没有 caption 时没有文本 fallback；has_fallback 只在 fallback 实际存在时为 true
      content[PER_MESSAGE_PROFILE] = profileContent(profile, false)
    }
    events.push({ content: withReply(content, replyTo), media: rendered.media })
  } else if (rendered.media.length === 1) {
    const media = rendered.media[0]!
    // 单张媒体可以自己携带任意文本 caption（body / formatted_body），不需要拆成多条事件。
    const content = hasText
      ? buildMediaCaptionContent(media, replyTo, profile, {
          body: rendered.body,
          ...(rendered.html ? { html: rendered.html } : {}),
          mentions: rendered.mentions,
          mentionRoom: rendered.mentionRoom,
        })
      : buildMediaBaseContent(media, replyTo, profile)
    events.push({ content, media: [media] })
  }
  return events
}

function profileContent(profile: PerMessageProfile, usedFallback: boolean): Record<string, unknown> {
  return {
    id: profile.id,
    ...(profile.displayname ? { displayname: profile.displayname } : {}),
    ...(profile.avatar_url !== undefined ? { avatar_url: profile.avatar_url } : {}),
    ...(usedFallback && profile.displayname ? { has_fallback: true } : {}),
  }
}

function applyTextFallback(text: RenderedText, profile: PerMessageProfile | undefined): RenderedText {
  const displayname = profile?.displayname
  if (!displayname) return text
  return {
    ...text,
    body: `${displayname}: ${text.body}`,
    ...(text.html
      ? { html: `<strong data-mx-profile-fallback>${escapeHtml(displayname)}: </strong>${text.html}` }
      : {}),
  }
}

/** MSC4274：media → gallery itemtypes 项（sender 上传后补 url/info）。 */
function galleryItem(media: OutboundMedia): Record<string, unknown> {
  return {
    itemtype: media.msgtype,
    ...(media.filename ? { body: media.filename } : {}),
    ...(media.type ? { info: { mimetype: media.type } } : {}),
  }
}

function mentionsContent(text: RenderedText): Record<string, unknown> | undefined {
  if (!text.mentions.length && !text.mentionRoom) return undefined
  const mentions: Record<string, unknown> = {}
  if (text.mentions.length) mentions.user_ids = text.mentions
  if (text.mentionRoom) mentions.room = true
  return mentions
}

function buildBaseTextContent(text: RenderedText, profile?: PerMessageProfile): Record<string, unknown> {
  const rendered = applyTextFallback(text, profile)
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body: rendered.body,
  }
  if (rendered.html) {
    content.format = 'org.matrix.custom.html'
    content.formatted_body = rendered.html
  }
  const mentions = mentionsContent(text)
  if (mentions) content['m.mentions'] = mentions
  if (profile) content[PER_MESSAGE_PROFILE] = profileContent(profile, Boolean(profile.displayname))
  return content
}

function withReply(content: Record<string, unknown>, replyTo?: string): Record<string, unknown> {
  if (!replyTo) return content
  return {
    ...content,
    'm.relates_to': { 'm.in_reply_to': { event_id: replyTo } },
  }
}

function buildTextContent(text: RenderedText, replyTo?: string, profile?: PerMessageProfile): Record<string, unknown> {
  return withReply(buildBaseTextContent(text, profile), replyTo)
}

function buildEditContent(text: RenderedText, editOf: string, profile?: PerMessageProfile): Record<string, unknown> {
  const newContent = buildBaseTextContent(text, profile)
  return {
    ...newContent,
    body: `* ${String(newContent.body ?? '')}`,
    'm.relates_to': { rel_type: 'm.replace', event_id: editOf },
    'm.new_content': newContent,
  }
}

/** 单张媒体带文本 caption：body / formatted_body 由媒体事件自己携带。 */
function buildMediaCaptionContent(
  media: OutboundMedia,
  replyTo: string | undefined,
  profile: PerMessageProfile | undefined,
  text: RenderedText,
): Record<string, unknown> {
  const rendered = applyTextFallback(text, profile)
  const content: Record<string, unknown> = {
    msgtype: media.msgtype,
    body: rendered.body,
  }
  if (rendered.html) {
    content.format = 'org.matrix.custom.html'
    content.formatted_body = rendered.html
  }
  const mentions = mentionsContent(text)
  if (mentions) content['m.mentions'] = mentions
  if (profile) content[PER_MESSAGE_PROFILE] = profileContent(profile, Boolean(profile.displayname))
  return withReply(content, replyTo)
}

/** 媒体事件的 content 骨架：sender 上传后补 url/info/body。 */
function buildMediaBaseContent(
  media: OutboundMedia,
  replyTo?: string,
  profile?: PerMessageProfile,
): Record<string, unknown> {
  const content: Record<string, unknown> = { msgtype: media.msgtype }
  if (profile) content[PER_MESSAGE_PROFILE] = profileContent(profile, Boolean(profile.displayname))
  return withReply(content, replyTo)
}
