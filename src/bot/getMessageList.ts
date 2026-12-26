import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { decodeEventMessage } from '../internal/eventMessage.ts'

export async function botGetMessageList<C extends Context>(
  this: MatrixBot<C>,
  channelId: string,
  next?: string,
  direction: Universal.Direction = 'before',
  limit?: number,
  order: Universal.Order = 'asc',
) {
  const dir = direction === 'after' ? 'f' : 'b'
  const response = await this.service.messages(channelId, { from: next, dir, limit })
  // 注意 filter 必须在 await 之后：.map() 返回 Promise，全是 truthy，先 filter 等于没过滤
  const decoded = await Promise.all(response.chunk.map((event) => decodeEventMessage(this, channelId, event, false)))
  const data = decoded.filter((message): message is Universal.Message => Boolean(message))
  // 服务器 chunk 与 dir 同序：dir=b 最新在前，dir=f 最旧在前；输出按 order 排
  const needReverse = order === 'asc' ? dir === 'b' : dir === 'f'
  if (needReverse) data.reverse()
  return { data, prev: response.start, next: response.end }
}
