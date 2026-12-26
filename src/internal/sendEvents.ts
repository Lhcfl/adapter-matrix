import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { OutboundEvent } from '../client/events.ts'

export async function sendEventsOrThrow<C extends Context>(
  bot: MatrixBot<C>,
  roomId: string,
  events: OutboundEvent[],
): Promise<string[]> {
  const result = await bot.service.sender.sendEvents(roomId, events)
  if (result.errors.length) {
    throw result.errors.length === 1 ? result.errors[0] : new AggregateError(result.errors)
  }
  return result.ids
}
