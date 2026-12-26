import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

export async function botCreateUpload<C extends Context>(
  this: MatrixBot<C>,
  ...uploads: Universal.Upload[]
): Promise<string[]> {
  return Promise.all(
    uploads.map(async (upload) => {
      const data = upload.data instanceof Uint8Array ? upload.data : new Uint8Array(upload.data as ArrayBuffer)
      const mxc = await this.service.media.upload(data, upload.type || 'application/octet-stream', upload.filename)
      // 返回 Satori 可用的内部代理地址；直接用 mxc:// 时 ctx.http.file 取不到
      return this.service.media.resolveUrl(mxc) ?? mxc
    }),
  )
}
