import type { segment } from '@satorijs/core'

import { GALLERY_MSGTYPE, type OutboundEvent, type OutboundMedia } from '../client/events.ts'
import { ElementsRenderer } from './elements.ts'

export interface OutboundOptions {
  replyTo?: string
  editOf?: string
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

  if (options.editOf && rendered.media.length) {
    throw new Error("can't edit a message into a media message")
  }
  if (options.editOf && !rendered.body.trim()) {
    throw new Error('edit message requires text content')
  }

  const events: OutboundEvent[] = []
  const hasText = rendered.body.trim().length > 0
  if (hasText && rendered.media.length < 2) {
    const text: RenderedText = {
      body: rendered.body,
      ...(rendered.html ? { html: rendered.html } : {}),
      mentions: rendered.mentions,
      mentionRoom: rendered.mentionRoom,
    }
    if (options.editOf) {
      events.push({ content: buildEditContent(text, options.editOf) })
    } else {
      events.push({ content: buildTextContent(text, replyTo) })
    }
  }

  if (rendered.media.length >= 2) {
    // MSC4274：多条媒体合成单个 m.gallery 事件；文本部分成为整组 caption
    const content: Record<string, unknown> = {
      msgtype: GALLERY_MSGTYPE,
      itemtypes: rendered.media.map((media) => galleryItem(media)),
    }
    if (hasText) {
      content.body = rendered.body.trim()
      if (rendered.html) {
        content.format = 'org.matrix.custom.html'
        content.formatted_body = rendered.html.trim()
      }
      const mentions = mentionsContent({
        body: rendered.body,
        mentions: rendered.mentions,
        mentionRoom: rendered.mentionRoom,
      })
      if (mentions) content['m.mentions'] = mentions
    }
    events.push({ content: withReply(content, replyTo), media: rendered.media })
  } else {
    let first = !events.length
    for (const media of rendered.media) {
      // 回复只挂在第一条消息上（文本或第一张媒体）
      const withReplyTo = first ? replyTo : undefined
      events.push({ content: buildMediaBaseContent(media, withReplyTo), media: [media] })
      first = false
    }
  }
  return events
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

function buildBaseTextContent(text: RenderedText): Record<string, unknown> {
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body: text.body,
  }
  if (text.html) {
    content.format = 'org.matrix.custom.html'
    content.formatted_body = text.html
  }
  const mentions = mentionsContent(text)
  if (mentions) content['m.mentions'] = mentions
  return content
}

function withReply(content: Record<string, unknown>, replyTo?: string): Record<string, unknown> {
  if (!replyTo) return content
  return {
    ...content,
    'm.relates_to': { 'm.in_reply_to': { event_id: replyTo } },
  }
}

function buildTextContent(text: RenderedText, replyTo?: string): Record<string, unknown> {
  return withReply(buildBaseTextContent(text), replyTo)
}

function buildEditContent(text: RenderedText, editOf: string): Record<string, unknown> {
  const newContent = buildBaseTextContent(text)
  return {
    ...newContent,
    body: `* ${text.body}`,
    'm.relates_to': { rel_type: 'm.replace', event_id: editOf },
    'm.new_content': newContent,
  }
}

/** 媒体事件的 content 骨架：sender 上传后补 url/info/body。 */
function buildMediaBaseContent(media: OutboundMedia, replyTo?: string): Record<string, unknown> {
  return withReply({ msgtype: media.msgtype }, replyTo)
}
