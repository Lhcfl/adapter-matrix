import { Adapter, type Context } from '@satorijs/core'

import { adapterConnect } from './adapter/connect.ts'
import { adapterDisconnect } from './adapter/disconnect.ts'
import type { MatrixBot } from './bot.ts'

/** 只负责把 client 的规范化事件接到 translation 上，再派发 Satori Session。 */
export class MatrixAdapter<C extends Context = Context> extends Adapter<C, MatrixBot<C>> {
  static reusable = true

  bot: MatrixBot<C>

  constructor(ctx: C, bot: MatrixBot<C>) {
    super(ctx)
    this.bot = bot
  }

  // 公开 API 由 adapter/ 下各文件实现，这里只挂载；私有辅助见 internal/
  connect = adapterConnect
  disconnect = adapterDisconnect
}
