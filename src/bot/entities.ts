import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { EntityContext } from '../translation/entities.ts'

export function botEntities<C extends Context>(this: MatrixBot<C>, powerLevel?: number): EntityContext {
  return {
    resolveMediaUrl: (mxc) => this.service.media.resolveUrl(mxc),
    isBot: (userId) => this.isBotUser(userId),
    ...(powerLevel !== undefined ? { powerLevel } : {}),
  }
}
