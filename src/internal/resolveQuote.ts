import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { RawRoomMessageEvent, RoomMessageContent } from '../client/events.ts'
import { buildFallbackQuote, buildQuotedMessage } from '../translation/inbound.ts'

export async function resolveQuote<C extends Context>(
  bot: MatrixBot<C>,
  roomId: string,
  content: RoomMessageContent,
): Promise<Universal.Message | undefined> {
  const lookup = await bot.service.lookupQuote(roomId, content)
  if (!lookup) return undefined
  if (lookup.event) {
    const member = await bot.memberOrUndefined(roomId, lookup.event.sender)
    const quoted = buildQuotedMessage(lookup.event as RawRoomMessageEvent, {
      mediaUrl: (mxc) => bot.service.media.resolveUrl(mxc),
      isBot: (userId) => bot.isBotUser(userId),
      ...(member ? { member } : {}),
    })
    if (quoted) return quoted
  }
  return buildFallbackQuote(lookup.eventId, lookup.fallbackUserId)
}
