import type { segment } from '@satorijs/core'

import type { OutboundPlan, OutboundText } from '../client/events.ts'
import { ElementsRenderer } from './elements.ts'

export interface OutboundOptions {
  replyTo?: string
  editOf?: string
}

/** Satori 元素树 → 自包含的 Matrix 发送计划（纯函数）。 */
export function planMessage(elements: segment[], options: OutboundOptions = {}): OutboundPlan {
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

  const plan: OutboundPlan = { media: rendered.media }
  if (rendered.body.trim()) {
    const text: OutboundText = {
      body: rendered.body,
      ...(rendered.html ? { html: rendered.html } : {}),
      mentions: rendered.mentions,
      mentionRoom: rendered.mentionRoom,
    }
    plan.text = text
  }
  if (replyTo) plan.replyTo = replyTo
  if (options.editOf) plan.editOf = options.editOf
  return plan
}
