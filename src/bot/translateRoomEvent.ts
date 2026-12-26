import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { MatrixEvent, MemberSnapshot, RoomMessageContent } from '../client/events.ts'
import { resolveQuote } from '../internal/resolveQuote.ts'
import { type InboundDraft, translateEvent } from '../translation/inbound.ts'

export async function botTranslateRoomEvent<C extends Context>(
  this: MatrixBot<C>,
  roomId: string,
  event: MatrixEvent<any>,
): Promise<InboundDraft | undefined> {
  if (event.type === 'm.room.encrypted') {
    this.logger.debug('ignoring encrypted event in %s (E2EE chat not supported)', roomId)
    return undefined
  }
  const room = await this.roomSnapshotOrFallback(roomId)
  const isDirect = this.service.dms.isDirect(roomId)
  const senderMember = await this.memberOrUndefined(roomId, event.sender)
  let targetMember: MemberSnapshot | undefined
  if (event.type === 'm.room.member' && event.state_key) {
    targetMember = await this.memberOrUndefined(roomId, event.state_key)
  }
  let quoted: Universal.Message | undefined
  if (event.type === 'm.room.message' && !room.isSpace) {
    const content = event.content as RoomMessageContent
    if (content?.['m.relates_to']?.['m.in_reply_to']?.event_id) {
      quoted = await resolveQuote(this, roomId, content)
    }
  }
  return translateEvent({
    selfUserId: this.service.userId,
    roomId,
    event,
    room,
    ...(senderMember ? { senderMember } : {}),
    ...(targetMember ? { targetMember } : {}),
    isDirect,
    mediaUrl: (mxc) => this.service.media.resolveUrl(mxc),
    isBot: (userId) => this.isBotUser(userId),
    ...(quoted ? { quoted } : {}),
  })
}
