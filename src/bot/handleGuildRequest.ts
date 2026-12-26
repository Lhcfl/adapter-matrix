import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botHandleGuildRequest<C extends Context>(
  this: MatrixBot<C>,
  guildId: string,
  approve: boolean,
  _comment?: string,
) {
  if (approve) await this.acceptInvite(guildId)
  else await this.rejectInvite(guildId)
}
