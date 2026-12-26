import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { MatrixService } from '../client/index.ts'
import { setupMediaRoute } from '../internal/setupMediaRoute.ts'
import { buildUser } from '../translation/entities.ts'

export async function botInitialize<C extends Context>(
  this: MatrixBot<C>,
  callback: (bot: MatrixBot<C>) => Promise<void>,
): Promise<void> {
  this.service = await MatrixService.create({
    homeserverUrl: this.config.homeserverUrl,
    auth: {
      ...(this.config.accessToken !== undefined ? { accessToken: this.config.accessToken } : {}),
      ...(this.config.userId !== undefined ? { userId: this.config.userId } : {}),
      ...(this.config.password !== undefined ? { password: this.config.password } : {}),
      ...(this.config.recoveryKey !== undefined ? { recoveryKey: this.config.recoveryKey } : {}),
      ...(this.config.dataDir !== undefined ? { dataDir: this.config.dataDir } : {}),
    },
    logger: this.logger,
    loadResource: async (src) => {
      if (src.startsWith('mxc://')) {
        const { data, type } = await this.service.download(src)
        return { data, ...(type ? { type } : {}) }
      }
      const result = await this.ctx.http.file(src)
      const data = result.data instanceof Uint8Array ? result.data : new Uint8Array(result.data as ArrayBuffer)
      return {
        data,
        ...(result.type ? { type: result.type } : {}),
        ...(result.filename ? { filename: result.filename } : {}),
      }
    },
  })
  // 先占位 user id，让内部媒体代理 URL 在生成头像地址前拿得到 selfId
  this.user = { id: this.service.userId, name: this.service.userId } as Universal.User
  setupMediaRoute(this)
  const profile = await this.service.getProfile(this.service.userId)
  this.user = buildUser(this.service.userId, profile, this.entities())
  await callback(this)
  this.ignoreBefore = this.service.sync.getIgnoreBefore()
  this.logger.debug('connected to %s', this.userId)
  this.online()
}
