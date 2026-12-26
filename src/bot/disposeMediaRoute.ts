import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export function botDisposeMediaRoute<C extends Context>(this: MatrixBot<C>): void {
  this.mediaRouteDispose?.()
  this.mediaRouteDispose = undefined
  this.service?.setMediaProxyBuilder(undefined)
}
