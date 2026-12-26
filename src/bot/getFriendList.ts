import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { MemberSnapshot } from '../client/events.ts'
import { buildUser } from '../translation/entities.ts'

export async function botGetFriendList<C extends Context>(
  this: MatrixBot<C>,
): Promise<Universal.List<Universal.Friend>> {
  const data: Universal.Friend[] = []
  const seen = new Set<string>()
  const joined = new Set(await this.service.rooms.loadJoinedRoomIds())
  for (const roomId of this.service.dms.getRoomIds()) {
    if (!joined.has(roomId)) continue
    let members: MemberSnapshot[]
    try {
      members = await this.service.rooms.getMembers(roomId)
    } catch {
      continue
    }
    for (const member of members) {
      if (member.userId === this.service.userId || member.membership !== 'join') continue
      if (seen.has(member.userId)) continue
      seen.add(member.userId)
      data.push({
        user: buildUser(
          member.userId,
          {
            ...(member.displayname ? { displayname: member.displayname } : {}),
            ...(member.avatarUrl ? { avatar_url: member.avatarUrl } : {}),
          },
          this.entities(),
        ),
        ...(member.displayname ? { nick: member.displayname } : {}),
      })
    }
  }
  return { data }
}
