import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botIsSpace<C extends Context>(this: MatrixBot<C>, roomId: string): Promise<boolean> {
  return this.service.rooms.isSpace(roomId)
}
