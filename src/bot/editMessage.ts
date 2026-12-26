import { type Context, h } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { sendEventsOrThrow } from '../internal/sendEvents.ts'
import { planMessage } from '../translation/outbound.ts'

export async function botEditMessage<C extends Context>(
  this: MatrixBot<C>,
  channelId: string,
  messageId: string,
  content: h.Fragment,
) {
  const events = planMessage(h.normalize(content), { editOf: messageId })
  await sendEventsOrThrow(this, channelId, events)
}
