import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { DM_GUILD_ID } from '../translation/constants.ts'
import { buildDmGuild, buildGuild } from '../translation/entities.ts'

export async function botGetGuild<C extends Context>(this: MatrixBot<C>, guildId: string): Promise<Universal.Guild> {
  if (guildId === DM_GUILD_ID) return buildDmGuild()
  const room = await this.roomSnapshotOrFallback(guildId)
  return buildGuild(room, this.entities())
}
