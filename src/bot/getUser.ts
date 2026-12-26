import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { buildUser } from '../translation/entities.ts'

export async function botGetUser<C extends Context>(this: MatrixBot<C>, userId: string): Promise<Universal.User> {
  const profile = await this.service.getProfile(userId)
  return buildUser(userId, profile, this.entities())
}
