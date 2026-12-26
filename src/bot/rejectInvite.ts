import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botRejectInvite<C extends Context>(this: MatrixBot<C>, roomId: string): Promise<void> {
  this.pendingInvites.delete(roomId)
  await this.service.declineInvite(roomId)
}
