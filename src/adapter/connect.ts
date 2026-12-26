import type { Context } from '@satorijs/core'

import type { MatrixAdapter } from '../adapter.ts'
import type { MatrixBot } from '../bot.ts'
import { handleInvite } from '../internal/handleInvite.ts'
import { handleMyMembership } from '../internal/handleMyMembership.ts'
import { handleRoomEvent } from '../internal/handleRoomEvent.ts'

export async function adapterConnect<C extends Context>(this: MatrixAdapter<C>, bot: MatrixBot<C>): Promise<void> {
  await bot.initialize(async (bot) => {
    await bot.service.start({
      onTimeline: (roomId, event) => handleRoomEvent(this, roomId, event),
      onState: (roomId, event) => handleRoomEvent(this, roomId, event),
      onInvite: (roomId, event) => handleInvite(this, roomId, event),
      onMyMembership: (payload) => handleMyMembership(this, payload),
    })
  })
}
