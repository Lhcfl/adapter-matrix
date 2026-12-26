import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { MemberSnapshot } from '../client/events.ts'

export async function botMemberOrUndefined<C extends Context>(
  this: MatrixBot<C>,
  roomId: string,
  userId: string,
): Promise<MemberSnapshot | undefined> {
  try {
    return await this.service.rooms.getMember(roomId, userId)
  } catch (error) {
    this.logger.debug('failed to fetch member %s in %s: %s', userId, roomId, (error as Error)?.message ?? error)
    return undefined
  }
}
