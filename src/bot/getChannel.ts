import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { DM_GUILD_ID } from '../translation/constants.ts'
import { buildChannel } from '../translation/entities.ts'

export async function botGetChannel<C extends Context>(
  this: MatrixBot<C>,
  channelId: string,
): Promise<Universal.Channel> {
  if (channelId === DM_GUILD_ID) throw new Error(`DM is a guild, not a channel: ${channelId}`)
  const room = await this.roomSnapshotOrFallback(channelId)
  return buildChannel(room, this.entities())
}
