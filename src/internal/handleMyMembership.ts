import type { Context } from '@satorijs/core'

import type { MatrixAdapter } from '../adapter.ts'
import type { MyMembershipPayload } from '../client/events.ts'
import { translateMyMembership } from '../translation/inbound.ts'
import { dispatchDraft } from './dispatchDraft.ts'

export async function handleMyMembership<C extends Context>(
  adapter: MatrixAdapter<C>,
  payload: MyMembershipPayload,
): Promise<void> {
  if (payload.initial) return
  const draft = translateMyMembership(
    payload.roomId,
    payload.event,
    adapter.bot.service.userId,
    payload.membership,
    payload.prevMembership,
  )
  if (draft) dispatchDraft(adapter, draft, payload.event)
  if (payload.membership === 'join' && payload.prevMembership !== 'join') {
    void adapter.bot.publishCommandDescriptions(payload.roomId)
  }
}
