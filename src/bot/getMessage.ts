import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { decodeEventMessage } from '../internal/eventMessage.ts'

export async function botGetMessage<C extends Context>(
  this: MatrixBot<C>,
  channelId: string,
  messageId: string,
): Promise<Universal.Message> {
  const event = await this.service.fetchEvent(channelId, messageId)
  const message = await decodeEventMessage(this, channelId, event, true)
  if (!message) throw new Error(`unsupported message: ${messageId}`)
  return message
}
