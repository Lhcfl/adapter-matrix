import { randomUUID } from 'node:crypto'

import type { MatrixEvent, OutboundMedia, OutboundPlan, OutboundText, SendResult } from './events.ts'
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
  media: OutboundMedia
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

  async sendPlan(roomId: string, plan: OutboundPlan): Promise<SendResult> {
    if (plan.editOf && plan.media.length) {
      return { ids: [], errors: [new Error("can't edit a message into a media message")] }
    }
    if (plan.editOf && !plan.text) {
      return { ids: [], errors: [new Error('edit message requires text content')] }
    }
    const textTxnId = plan.text ? this.generateTxnId() : undefined
    const mediaTxnIds = plan.media.map(() => this.generateTxnId())
    return this.enqueue(roomId, () => this.executePlan(roomId, plan, textTxnId, mediaTxnIds))
  }

  private async executePlan(
    roomId: string,
    plan: OutboundPlan,
    textTxnId: string | undefined,
    mediaTxnIds: string[],
  ): Promise<SendResult> {
    const ids: string[] = []
    const errors: Error[] = []

    const uploaded: UploadedMedia[] = []
    try {
      for (const media of plan.media) {
        const loaded = await this.loadAndUpload(media)
        uploaded.push(loaded)
      }
    } catch (error) {
      errors.push(toError(error))
      this.logger?.warn?.('media upload failed in %s: %s', roomId, toError(error).message)
      return { ids, errors }
    }

    if (plan.editOf && plan.text) {
      try {
        const id = await this.transport.sendEvent(
          roomId,
          'm.room.message',
          buildEditContent(plan.text, plan.editOf),
          textTxnId,
        )
        ids.push(id)
      } catch (error) {
        errors.push(toError(error))
      }
      return { ids, errors }
    }

    if (plan.text) {
      try {
        const id = await this.transport.sendEvent(
          roomId,
          'm.room.message',
          buildTextContent(plan.text, plan.replyTo),
          textTxnId,
        )
        ids.push(id)
      } catch (error) {
        errors.push(toError(error))
        this.logger?.warn?.('failed to send message in %s: %s', roomId, toError(error).message)
        return { ids, errors }
      }
    }

    for (let index = 0; index < uploaded.length; index++) {
      const item = uploaded[index]!
      const replyTo = plan.text ? undefined : index === 0 ? plan.replyTo : undefined
      try {
        const id = await this.transport.sendEvent(
          roomId,
          'm.room.message',
          buildMediaContent(item, replyTo),
          mediaTxnIds[index],
        )
        ids.push(id)
      } catch (error) {
        errors.push(toError(error))
        this.logger?.warn?.('failed to send media in %s: %s', roomId, toError(error).message)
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
      media,
      type: resolvedType,
      ...(filename ? { filename } : {}),
      size: data.byteLength,
    }
  }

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

  /** Matrix 没有取消表态接口，只能撤回自己发的、key 相同的 m.reaction。 */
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

function mentionsContent(text: OutboundText): Record<string, unknown> | undefined {
  if (!text.mentions.length && !text.mentionRoom) return undefined
  const mentions: Record<string, unknown> = {}
  if (text.mentions.length) mentions.user_ids = text.mentions
  if (text.mentionRoom) mentions.room = true
  return mentions
}

function buildBaseTextContent(text: OutboundText): Record<string, unknown> {
  const content: Record<string, unknown> = {
    msgtype: 'm.text',
    body: text.body,
  }
  if (text.html) {
    content.format = 'org.matrix.custom.html'
    content.formatted_body = text.html
  }
  const mentions = mentionsContent(text)
  if (mentions) content['m.mentions'] = mentions
  return content
}

function withReply(content: Record<string, unknown>, replyTo?: string): Record<string, unknown> {
  if (!replyTo) return content
  return {
    ...content,
    'm.relates_to': { 'm.in_reply_to': { event_id: replyTo } },
  }
}

export function buildTextContent(text: OutboundText, replyTo?: string): Record<string, unknown> {
  return withReply(buildBaseTextContent(text), replyTo)
}

export function buildEditContent(text: OutboundText, editOf: string): Record<string, unknown> {
  const newContent = buildBaseTextContent(text)
  return {
    ...newContent,
    body: `* ${text.body}`,
    'm.relates_to': { rel_type: 'm.replace', event_id: editOf },
    'm.new_content': newContent,
  }
}

function buildMediaContent(item: UploadedMedia, replyTo?: string): Record<string, unknown> {
  const content: Record<string, unknown> = {
    msgtype: item.media.msgtype,
    body: item.filename || item.media.msgtype,
    url: item.mxc,
    ...(item.filename ? { filename: item.filename } : {}),
    info: {
      mimetype: item.type,
      size: item.size,
    },
  }
  return withReply(content, replyTo)
}
