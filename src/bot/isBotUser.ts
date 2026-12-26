import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export function botIsBotUser<C extends Context>(this: MatrixBot<C>, userId: string): boolean {
  return this.ctx.bots.some((other) => other.userId === userId || other.selfId === userId)
}
