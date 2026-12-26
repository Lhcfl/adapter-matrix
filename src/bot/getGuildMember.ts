import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { powerLevelOf } from '../client/rooms.ts'
import { DM_GUILD_ID } from '../translation/constants.ts'
import { buildMember } from '../translation/entities.ts'

export async function botGetGuildMember<C extends Context>(
  this: MatrixBot<C>,
  guildId: string,
  userId: string,
): Promise<Universal.GuildMember> {
  if (guildId === DM_GUILD_ID) {
    const joined = new Set(await this.service.rooms.loadJoinedRoomIds())
    for (const roomId of this.service.dms.getRoomIds()) {
      if (!joined.has(roomId)) continue
      const member = await this.service.rooms.getMember(roomId, userId).catch(() => undefined)
      if (member?.membership === 'join') return buildMember(member, this.entities())
    }
    throw new Error(`member not found: ${userId}`)
  }
  const [member, levels] = await Promise.all([
    this.service.rooms.getMember(guildId, userId),
    this.service.rooms.getPowerLevels(guildId).catch(() => ({})),
  ])
  if (!member) throw new Error(`member not found: ${userId}`)
  return buildMember(member, this.entities(powerLevelOf(levels, userId)))
}
