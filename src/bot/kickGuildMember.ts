import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botKickGuildMember<C extends Context>(
  this: MatrixBot<C>,
  guildId: string,
  userId: string,
  permanent = false,
) {
  if (permanent) await this.service.ban(guildId, userId)
  else await this.service.kick(guildId, userId)
}
