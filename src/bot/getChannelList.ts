import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { DM_GUILD_ID } from '../translation/constants.ts'
import { buildChannel } from '../translation/entities.ts'

export async function botGetChannelList<C extends Context>(
  this: MatrixBot<C>,
  guildId: string,
): Promise<Universal.List<Universal.Channel>> {
  if (guildId === DM_GUILD_ID) {
    const joined = await this.service.rooms.loadJoinedRoomIds()
    const data: Universal.Channel[] = []
    for (const roomId of joined) {
      if (!this.service.dms.isDirect(roomId)) continue
      const room = await this.roomSnapshotOrFallback(roomId)
      data.push(buildChannel({ ...room, isDirect: true }, this.entities()))
    }
    return { data }
  }
  const room = await this.roomSnapshotOrFallback(guildId)
  if (room.isSpace) {
    const joined = new Set(await this.service.rooms.loadJoinedRoomIds())
    const data: Universal.Channel[] = []
    for (const child of room.spaceChildren) {
      if (!joined.has(child.roomId)) continue
      const childRoom = await this.roomSnapshotOrFallback(child.roomId)
      data.push(buildChannel({ ...childRoom, isDirect: false }, this.entities()))
    }
    return { data }
  }
  return { data: [buildChannel(room, this.entities())] }
}
