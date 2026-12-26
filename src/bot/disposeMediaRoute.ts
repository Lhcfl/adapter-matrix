import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export function botDisposeMediaRoute<C extends Context>(this: MatrixBot<C>): void {
  const service = this.service
  if (!service) return
  service.mediaRouteDispose?.()
  service.mediaRouteDispose = undefined
  service.media.setProxyUrlBuilder(undefined)
}
