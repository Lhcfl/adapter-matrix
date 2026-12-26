import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export function setupMediaRoute<C extends Context>(bot: MatrixBot<C>): void {
  if (bot.service.mediaRouteDispose) return
  bot.service.mediaRouteDispose = bot.defineInternalRoute('/media', async ({ method, query }) => {
    if (method.toUpperCase() !== 'GET') return { status: 405 }
    const mxc = query.get('mxc')
    if (!mxc?.startsWith('mxc://')) return { status: 400 }
    try {
      const { data, type } = await bot.service.media.download(mxc)
      const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
      return { status: 200, body, headers: new Headers({ 'content-type': type }) }
    } catch (error) {
      bot.logger.warn('failed to proxy media %s: %s', mxc, (error as Error)?.message ?? error)
      return { status: 502 }
    }
  })
  bot.service.media.setProxyUrlBuilder((mxc: string) => bot.getInternalUrl('/media', { mxc }))
}
