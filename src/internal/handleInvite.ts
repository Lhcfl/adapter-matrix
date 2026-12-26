import type { Context } from '@satorijs/core'

import type { MatrixAdapter } from '../adapter.ts'
import type { MatrixEvent, RoomMemberContent } from '../client/events.ts'
import { translateInvite } from '../translation/inbound.ts'
import { dispatchDraft } from './dispatchDraft.ts'

export async function handleInvite<C extends Context>(
  adapter: MatrixAdapter<C>,
  roomId: string,
  event: MatrixEvent<RoomMemberContent>,
): Promise<void> {
  adapter.bot.recordInvite(roomId, event)
  const draft = translateInvite(roomId, event, adapter.bot.service.userId)
  dispatchDraft(adapter, draft, event)
  if (adapter.bot.config.autoJoin) {
    void adapter.bot.acceptInvite(roomId).catch((error) => {
      adapter.bot.logger.warn('failed to join %s: %s', roomId, (error as Error)?.message ?? error)
    })
  }
}
