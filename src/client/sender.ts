import { randomUUID } from 'node:crypto'

import { msc4144 } from '../msc/msc4144.ts'
import type { MatrixEvent, OutboundEvent, OutboundMedia, SendResult } from './events.ts'
import type { LoggerLike } from './logger.ts'
import { findOwnReaction } from './relations.ts'

export interface LoadedResource {
  data: Uint8Array
  type?: string
  filename?: string
}

export type ResourceLoader = (src: string) => Promise<LoadedResource>

export interface SenderTransport {
  upload(data: Uint8Array, type: string, filename?: string): Promise<string>
  sendEvent(roomId: string, eventType: string, content: Record<string, unknown>, txnId?: string): Promise<string>
  redact(roomId: string, eventId: string, reason?: string, txnId?: string): Promise<string>
  fetchRelations(roomId: string, eventId: string, relType: string, eventType?: string): Promise<MatrixEvent<any>[]>
}

export interface SenderOptions {
  selfUserId: string
  logger?: LoggerLike
  loadResource?: ResourceLoader
  generateTxnId?: () => string
}

interface UploadedMedia {
  mxc: string
  type: string
  filename?: string
  size: number
}

async function defaultLoadResource(src: string): Promise<LoadedResource> {
  const response = await fetch(src)
  if (!response.ok) throw new Error(`failed to load media source: HTTP ${response.status}`)
  let filename: string | undefined
  try {
    const pathname = new URL(src).pathname
    const last = pathname.split('/').filter(Boolean).pop()
    if (last) filename = decodeURIComponent(last)
  } catch {
    // src 不是合法 URL 时忽略文件名推断
  }
  return {
    data: new Uint8Array(await response.arrayBuffer()),
    ...(response.headers.get('content-type') ? { type: response.headers.get('content-type')! } : {}),
    ...(filename ? { filename } : {}),
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * 出站发送：同一房间串行 FIFO、不同房间并行；计划入队时固定事务 id，重试复用。
 * 计划内多条消息时先上传全部媒体，再按顺序发送；发送阶段部分成功会保留已成功 id。
 */
export class Sender {
  private readonly transport: SenderTransport
  private readonly selfUserId: string
  private readonly logger?: LoggerLike
  private readonly loadResource: ResourceLoader
  private readonly generateTxnId: () => string
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(transport: SenderTransport, options: SenderOptions) {
    this.transport = transport
    this.selfUserId = options.selfUserId
    this.logger = options.logger
    this.loadResource = options.loadResource ?? defaultLoadResource
    this.generateTxnId = options.generateTxnId ?? (() => randomUUID())
  }

  private enqueue<T>(roomId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(roomId) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(roomId, tail)
    void tail.finally(() => {
      if (this.queues.get(roomId) === tail) this.queues.delete(roomId)
    })
    return run
  }

  async sendEvents(roomId: string, events: OutboundEvent[]): Promise<SendResult> {
    const txnIds = events.map(() => this.generateTxnId())
    return this.enqueue(roomId, () => this.executeEvents(roomId, events, txnIds))
  }

  private async executeEvents(roomId: string, events: OutboundEvent[], txnIds: string[]): Promise<SendResult> {
    const ids: string[] = []
    const errors: Error[] = []

    const uploaded: UploadedMedia[] = []
    try {
      for (const event of events) {
        for (const media of event.media ?? []) {
          uploaded.push(await this.loadAndUpload(media))
        }
      }
    } catch (error) {
      const err = toError(error)
      errors.push(err)
      this.logger?.warn?.('media upload failed in %s: %s', roomId, err.message)
      return { ids, errors }
    }

    let mediaIndex = 0
    for (let index = 0; index < events.length; index++) {
      const event = events[index]!
      const eventType = event.eventType ?? 'm.room.message'
      const media = event.media ?? []
      try {
        let content: Record<string, unknown>
        if (media.length === 0) {
          content = event.content
        } else if (media.length === 1) {
          const uploadedMedia = uploaded[mediaIndex++]!
          content =
            eventType === 'm.sticker'
              ? buildStickerContent(event.content, uploadedMedia)
              : buildMediaContent(event.content, uploadedMedia, media[0]!.msgtype)
        } else {
          content = buildGalleryContent(event.content, uploaded, mediaIndex)
          mediaIndex += media.length
        }
        const id = await this.transport.sendEvent(roomId, eventType, content, txnIds[index])
        ids.push(id)
      } catch (error) {
        const err = toError(error)
        errors.push(err)
        this.logger?.warn?.('failed to send message in %s: %s', roomId, err.message)
        break
      }
    }

    return { ids, errors }
  }

  private async loadAndUpload(media: OutboundMedia): Promise<UploadedMedia> {
    let data = media.data
    let type = media.type
    let filename = media.filename
    if (!data) {
      if (!media.src) throw new Error('media element has neither data nor src')
      const loaded = await this.loadResource(media.src)
      data = loaded.data
      type ||= loaded.type
      filename ||= loaded.filename
    }
    const resolvedType = type || 'application/octet-stream'
    const mxc = await this.transport.upload(data, resolvedType, filename)
    return {
      mxc,
      type: resolvedType,
      ...(filename ? { filename } : {}),
      size: data.byteLength,
    }
  }

  /**
   * Matrix reaction 的 key 是任意字符串（Unicode emoji、自定义 emote shortcode 等），
   * 不要在这里加字符集、长度或图片包 shortcode 校验。
   */
  react(roomId: string, eventId: string, key: string): Promise<string> {
    const txnId = this.generateTxnId()
    return this.enqueue(roomId, () =>
      this.transport.sendEvent(
        roomId,
        'm.reaction',
        {
          'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key },
        },
        txnId,
      ),
    )
  }

  /**
   * Matrix 没有取消表态接口，只能撤回自己发的、key 相同的 m.reaction。
   * 与 react 一致：key 是任意字符串，按原值精确匹配，不做规范化或校验。
   */
  unreact(roomId: string, eventId: string, key: string): Promise<string | undefined> {
    const txnId = this.generateTxnId()
    return this.enqueue(roomId, async () => {
      const events = await this.transport.fetchRelations(roomId, eventId, 'm.annotation', 'm.reaction')
      const reactionId = findOwnReaction(events, this.selfUserId, eventId, key)
      if (!reactionId) return undefined
      return this.transport.redact(roomId, reactionId, undefined, txnId)
    })
  }

  redact(roomId: string, eventId: string, reason?: string): Promise<string> {
    const txnId = this.generateTxnId()
    return this.enqueue(roomId, () => this.transport.redact(roomId, eventId, reason, txnId))
  }
}

function buildStickerContent(base: Record<string, unknown>, item: UploadedMedia): Record<string, unknown> {
  const body = typeof base.body === 'string' && base.body.trim() ? base.body : item.filename || 'sticker'
  return {
    ...base,
    body,
    url: item.mxc,
    info: {
      ...(base.info && typeof base.info === 'object' ? base.info : {}),
      mimetype: item.type,
      size: item.size,
    },
  }
}

function buildMediaContent(
  base: Record<string, unknown>,
  item: UploadedMedia,
  msgtype: string,
): Record<string, unknown> {
  const caption = typeof base.body === 'string' && base.body.length > 0 ? base.body : undefined
  const profile = msc4144.readPerMessageProfile(base)
  const fallback = !caption && profile?.has_fallback === true && profile.displayname ? `${profile.displayname}: ` : ''
  const content: Record<string, unknown> = {
    ...base,
    msgtype,
    body: caption ?? `${fallback}${item.filename || msgtype}`,
    url: item.mxc,
    ...(item.filename ? { filename: item.filename } : fallback ? { filename: msgtype } : {}),
    info: {
      ...(base.info && typeof base.info === 'object' ? base.info : {}),
      mimetype: item.type,
      size: item.size,
    },
  }
  return content
}

/** MSC4274：把上传结果填进 content.itemtypes（不修改传入对象）。 */
function buildGalleryContent(
  content: Record<string, unknown>,
  uploaded: UploadedMedia[],
  start: number,
): Record<string, unknown> {
  const itemtypes = Array.isArray(content.itemtypes) ? (content.itemtypes as Record<string, unknown>[]) : []
  const items = itemtypes.map((item, index) => {
    const itemUpload = uploaded[start + index]!
    const prevInfo = item.info && typeof item.info === 'object' ? item.info : {}
    return {
      ...item,
      body: itemUpload.filename || (typeof item.body === 'string' ? item.body : '') || '',
      url: itemUpload.mxc,
      ...(itemUpload.filename ? { filename: itemUpload.filename } : {}),
      info: { mimetype: itemUpload.type, size: itemUpload.size, ...prevInfo },
    }
  })
  return { ...content, itemtypes: items }
}
