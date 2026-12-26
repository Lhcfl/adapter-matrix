import type { Context, Universal } from '@satorijs/core'
import type { MatrixBot } from '../bot'
import type { MatrixEvent, RawRoomMessageEvent, RoomMessageContent } from '../client/events'
import { buildQuotedMessage } from '../internal/inbound'
import { resolveQuote } from './resolveQuote'

export async function decodeEventMessage<C extends Context>(
  bot: MatrixBot<C>,
  roomId: string,
  event: MatrixEvent<unknown>,
  withQuote: boolean,
): Promise<Universal.Message | undefined> {
  if (event.type !== 'm.room.message' && event.type !== 'm.sticker') return undefined
  const member = await bot.memberOrUndefined(roomId, event.sender)
  const message = buildQuotedMessage(event as RawRoomMessageEvent, {
    mediaUrl: (mxc) => bot.service.media.resolveUrl(mxc),
    isBot: (userId) => bot.isBotUser(userId),
    ...(member ? { member } : {}),
  })
  if (!message) return undefined
  if (withQuote && event.type === 'm.room.message') {
    const content = event.content as RoomMessageContent
    if (content?.['m.relates_to']?.['m.in_reply_to']?.event_id) {
      message.quote = await resolveQuote(bot, roomId, content)
    }
  }
  return message
}
