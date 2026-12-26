import type { Context } from '@satorijs/core'

import type { MatrixAdapter } from '../adapter.ts'
import type { MatrixBot } from '../bot.ts'

export async function adapterDisconnect<C extends Context>(this: MatrixAdapter<C>, bot: MatrixBot<C>): Promise<void> {
  try {
    await bot.service?.stop()
  } finally {
    bot.disposeMediaRoute()
  }
}
