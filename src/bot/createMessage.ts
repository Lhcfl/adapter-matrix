import type { Context, h, Universal } from '@satorijs/core'
import type { MatrixBot } from '../bot'

export async function botCreateMessage<C extends Context = Context>(
  this: MatrixBot<C>,
  _channelId: string,
  _content: h.Fragment,
  _referrer?: string,
  _options?: Universal.SendOptions,
): Promise<Universal.Message[]> {
  throw new Error('TODO: Not Implemented')
}
