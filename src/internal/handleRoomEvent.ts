import type { Context } from '@satorijs/core'

import type { MatrixAdapter } from '../adapter.ts'
import type { MatrixEvent } from '../client/events.ts'
import { dispatchDraft } from './dispatchDraft.ts'

export async function handleRoomEvent<C extends Context>(
  adapter: MatrixAdapter<C>,
  roomId: string,
  event: MatrixEvent<any>,
): Promise<void> {
  try {
    const draft = await adapter.bot.translateRoomEvent(roomId, event)
    if (draft) dispatchDraft(adapter, draft, event)
  } catch (error) {
    adapter.bot.logger.warn('failed to dispatch %s in %s: %s', event.type, roomId, (error as Error)?.message ?? error)
  }
}
