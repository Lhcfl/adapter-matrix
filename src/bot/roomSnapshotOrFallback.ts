import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { RoomSnapshot } from '../client/events.ts'
import { emptyRoomSnapshot } from '../client/rooms.ts'

export async function botRoomSnapshotOrFallback<C extends Context>(
  this: MatrixBot<C>,
  roomId: string,
): Promise<RoomSnapshot> {
  try {
    return await this.service.rooms.getRoomSnapshot(roomId)
  } catch (error) {
    this.logger.debug('failed to fetch room state for %s: %s', roomId, (error as Error)?.message ?? error)
    return emptyRoomSnapshot(roomId, this.service.dms.isDirect(roomId))
  }
}
