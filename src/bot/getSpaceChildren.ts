import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botGetSpaceChildren<C extends Context>(
  this: MatrixBot<C>,
  roomId: string,
): Promise<{ roomId: string; content: Record<string, unknown> }[]> {
  const children = await this.service.rooms.getSpaceChildren(roomId)
  return children.map((child) => ({
    roomId: child.roomId,
    content: {
      ...(child.via.length ? { via: child.via } : {}),
      ...(child.order !== undefined ? { order: child.order } : {}),
      ...(child.suggested !== undefined ? { suggested: child.suggested } : {}),
    },
  }))
}
