import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { MatrixEvent, RoomMemberContent } from '../client/events.ts'

export function botRecordInvite<C extends Context>(
  this: MatrixBot<C>,
  roomId: string,
  event: MatrixEvent<RoomMemberContent>,
): void {
  this.pendingInvites.set(roomId, {
    sender: event.sender,
    isDirect: Boolean(event.content?.is_direct),
  })
}
