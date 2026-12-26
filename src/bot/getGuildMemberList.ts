import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { MemberSnapshot } from '../client/events.ts'
import { powerLevelOf } from '../client/rooms.ts'
import { DM_GUILD_ID } from '../translation/constants.ts'
import { buildMember } from '../translation/entities.ts'

export async function botGetGuildMemberList<C extends Context>(
  this: MatrixBot<C>,
  guildId: string,
): Promise<Universal.List<Universal.GuildMember>> {
  if (guildId === DM_GUILD_ID) {
    const data: Universal.GuildMember[] = []
    const seen = new Set<string>()
    const joined = new Set(await this.service.rooms.loadJoinedRoomIds())
    for (const roomId of this.service.dms.getRoomIds()) {
      if (!joined.has(roomId)) continue
      let members: MemberSnapshot[]
      let levels = {}
      try {
        ;[members, levels] = await Promise.all([
          this.service.rooms.getMembers(roomId),
          this.service.rooms.getPowerLevels(roomId),
        ])
      } catch {
        continue
      }
      for (const member of members) {
        if (member.membership !== 'join' || seen.has(member.userId)) continue
        seen.add(member.userId)
        data.push(buildMember(member, this.entities(powerLevelOf(levels, member.userId))))
      }
    }
    return { data }
  }
  const [members, levels] = await Promise.all([
    this.service.rooms.getMembers(guildId),
    this.service.rooms.getPowerLevels(guildId).catch(() => ({})),
  ])
  return {
    data: members
      .filter((member) => member.membership === 'join')
      .map((member) => buildMember(member, this.entities(powerLevelOf(levels, member.userId)))),
  }
}
