import { type Context, h, type Universal } from '@satorijs/core'

import type { MatrixAdapter } from '../adapter.ts'
import type { MatrixEvent } from '../client/events.ts'
import type { InboundDraft } from '../translation/inbound.ts'

export function dispatchDraft<C extends Context>(
  adapter: MatrixAdapter<C>,
  draft: InboundDraft,
  event?: MatrixEvent<any>,
): void {
  const session = adapter.bot.session()
  session.type = draft.type
  session.timestamp = draft.timestamp
  if (draft.channelId) session.channelId = draft.channelId
  if (draft.isDirect !== undefined) session.isDirect = draft.isDirect
  if (draft.guild) session.event.guild = draft.guild as Universal.Guild
  if (draft.guildId) {
    if (!session.event.guild) session.event.guild = { id: draft.guildId } as Universal.Guild
    session.event.guild.id = draft.guildId
  }
  if (draft.user) session.event.user = draft.user
  if (draft.member) {
    session.event.member = draft.member
    if (!draft.user) session.event.user = draft.member.user
  }
  if (draft.userId) session.userId = draft.userId
  if (draft.operatorId) session.operatorId = draft.operatorId
  if (draft.message) {
    session.event.message = draft.message
  } else if (draft.content !== undefined) {
    session.event.message = {
      content: draft.content,
      elements: h.parse(draft.content),
    } as Universal.Message
  }
  if (draft.messageId !== undefined) session.messageId = draft.messageId
  if (event) session.setInternal('matrix', event)
  adapter.bot.dispatch(session)
}
