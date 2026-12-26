import { type Context, h } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { sendPlanOrThrow } from '../internal/sendPlan.ts'
import { planMessage } from '../translation/outbound.ts'

export async function botEditMessage<C extends Context>(
  this: MatrixBot<C>,
  channelId: string,
  messageId: string,
  content: h.Fragment,
) {
  const plan = planMessage(h.normalize(content), { editOf: messageId })
  await sendPlanOrThrow(this, plan, channelId)
}
