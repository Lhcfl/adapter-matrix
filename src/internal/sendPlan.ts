import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { OutboundPlan } from '../client/events.ts'

export async function sendPlanOrThrow<C extends Context>(
  bot: MatrixBot<C>,
  plan: OutboundPlan,
  channelId: string,
): Promise<string[]> {
  const result = await bot.service.sender.sendPlan(channelId, plan)
  if (result.errors.length) {
    throw result.errors.length === 1 ? result.errors[0] : new AggregateError(result.errors)
  }
  return result.ids
}
