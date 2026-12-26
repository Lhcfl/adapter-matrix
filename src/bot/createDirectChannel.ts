import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { buildChannel } from '../translation/entities.ts'

export async function botCreateDirectChannel<C extends Context>(
  this: MatrixBot<C>,
  userId: string,
): Promise<Universal.Channel> {
  const roomId = await this.service.dms.ensureDirectRoom(userId)
  const room = await this.roomSnapshotOrFallback(roomId)
  return buildChannel({ ...room, isDirect: true }, this.entities())
}
