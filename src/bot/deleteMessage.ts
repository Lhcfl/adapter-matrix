import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botDeleteMessage<C extends Context>(this: MatrixBot<C>, channelId: string, messageId: string) {
  await this.service.sender.redact(channelId, messageId)
}
