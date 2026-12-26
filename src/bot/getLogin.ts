import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { buildUser } from '../translation/entities.ts'

export async function botGetLogin<C extends Context>(this: MatrixBot<C>): Promise<Universal.Login> {
  if (!this.service) throw new Error('Matrix bot is not initialized')
  const profile = await this.service.getProfile(this.service.userId)
  this.user = buildUser(this.service.userId, profile, this.entities())
  return this.toJSON()
}
