import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { buildDmGuild, buildGuild } from '../translation/entities.ts'

export async function botGetGuildList<C extends Context>(this: MatrixBot<C>): Promise<Universal.List<Universal.Guild>> {
  const joined = await this.service.rooms.loadJoinedRoomIds()
  const roomIds = joined.filter((roomId) => !this.service.dms.isDirect(roomId))
  const data = await Promise.all(
    roomIds.map(async (roomId) => buildGuild(await this.roomSnapshotOrFallback(roomId), this.entities())),
  )
  data.push(buildDmGuild())
  return { data }
}
