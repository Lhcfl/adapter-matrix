import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botAcceptInvite<C extends Context>(this: MatrixBot<C>, roomId: string): Promise<void> {
  const info = this.pendingInvites.get(roomId)
  await this.service.acceptInvite(roomId)
  this.pendingInvites.delete(roomId)
  if (info?.isDirect && info.sender) {
    await this.service.addDirectRoom(info.sender, roomId).catch((error) => {
      this.logger.warn('failed to mark %s as direct: %s', roomId, (error as Error)?.message ?? error)
    })
  }
}
