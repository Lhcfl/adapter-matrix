import type { MatrixEvent, RawRoomMessageEvent, RoomMessageContent } from './events.ts'
import type { LoggerLike } from './logger.ts'

export type EventFetcher = (roomId: string, eventId: string) => Promise<MatrixEvent<any>>

export function getRelationTarget(content: RoomMessageContent | undefined, relType: string): string | undefined {
  const relates = content?.['m.relates_to']
  if (!relates || relates.rel_type !== relType) return undefined
  return relates.event_id
}

export function getReplyTarget(content: RoomMessageContent | undefined): string | undefined {
  return content?.['m.relates_to']?.['m.in_reply_to']?.event_id
}

// reaction key 允许任意字符串，不要额外限制字符集或格式。
export function getReactionTarget(
  content: RoomMessageContent | undefined,
): { eventId: string; key: string } | undefined {
  const relates = content?.['m.relates_to']
  if (relates?.rel_type !== 'm.annotation' || !relates.event_id || !relates.key) return undefined
  return { eventId: relates.event_id, key: relates.key }
}

/**
 * 被引用事件取不到时，从回复消息自身推断被回复者：
 * 1. 富回复 fallback：正文第一行 `> <@user:server> ...`
 * 2. `m.mentions` 里唯一那个人
 */
export function guessQuotedUserId(content: RoomMessageContent): string | undefined {
  const fallback = content.body?.match(/^>\s*<(@[^>\s]+)>/)
  if (fallback?.[1]) return fallback[1]
  const mentioned = content['m.mentions']?.user_ids?.filter(Boolean) ?? []
  if (mentioned.length === 1) return mentioned[0]
  return undefined
}

export interface QuoteLookupResult {
  eventId: string
  event?: MatrixEvent<any>
  fallbackUserId?: string
  failed?: boolean
}

/** 解析 m.in_reply_to 指向的事件；404 等失败退化成 id + 猜测的发送者，不丢弃当前消息。 */
export async function lookupQuote(
  roomId: string,
  content: RoomMessageContent,
  fetchEvent: EventFetcher,
  logger?: LoggerLike,
): Promise<QuoteLookupResult | undefined> {
  const target = getReplyTarget(content)
  if (!target) return undefined
  try {
    const event = await fetchEvent(roomId, target)
    return { eventId: target, event }
  } catch (error: any) {
    logger?.warn?.(
      'failed to fetch quoted event %s in %s: %s',
      target,
      roomId,
      error?.errcode ?? error?.message ?? error,
    )
    const fallbackUserId = guessQuotedUserId(content)
    return {
      eventId: target,
      ...(fallbackUserId ? { fallbackUserId } : {}),
      failed: true,
    }
  }
}

/** 从 m.annotation 关系里找出自己在目标消息上、key 相同的 reaction 事件 id。 */
export function findOwnReaction(
  events: MatrixEvent<any>[],
  selfUserId: string,
  targetEventId: string,
  key: string,
): string | undefined {
  for (const event of events) {
    if (event.sender !== selfUserId) continue
    if (event.type !== 'm.reaction') continue
    const relates = (event.content as any)?.['m.relates_to']
    if (relates?.rel_type !== 'm.annotation') continue
    if (relates.event_id !== targetEventId || relates.key !== key) continue
    if (event.event_id) return event.event_id
  }
  return undefined
}

export type { RawRoomMessageEvent }
