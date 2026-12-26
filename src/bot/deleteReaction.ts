import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botDeleteReaction<C extends Context>(
  this: MatrixBot<C>,
  channelId: string,
  messageId: string,
  emojiId: string,
) {
  await this.service.sender.unreact(channelId, messageId, emojiId)
}
