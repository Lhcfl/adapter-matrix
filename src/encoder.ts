import { Context, MessageEncoder, segment, type Universal } from '@satorijs/core'

import type { MatrixBot } from './bot.ts'
import { MatrixRenderer, type PendingMedia } from './renderer.ts'

export class MatrixMessageEncoder<C extends Context = Context> extends MessageEncoder<C, MatrixBot<C>> {
  private renderer = new MatrixRenderer()

  async visit(element: segment) {
    await this.renderer.visit(element)
  }

  private async loadMedia(media: PendingMedia, replyTo?: string) {
    let data: Uint8Array
    let type = media.type
    let filename = media.filename
    if (media.data) {
      data = media.data
    } else {
      const result = await this.bot.ctx.http.file(media.src!)
      data = new Uint8Array(result.data as ArrayBuffer)
      type ||= result.type
      filename ||= result.filename
    }
    return {
      data,
      type: type || 'application/octet-stream',
      filename,
      msgtype: media.msgtype,
      body: filename || media.msgtype,
      replyTo,
    }
  }

  private pushResult(id: string, content: string) {
    const message: Universal.Message = { id, content }
    this.results.push(message)
  }

  async flush() {
    const rendered = this.renderer.result()
    this.renderer = new MatrixRenderer()
    const { replyTo } = rendered

    try {
      if (rendered.body.trim() || !rendered.media.length) {
        if (!rendered.body.trim()) return
        const id = await this.bot.connection.sendMessage(this.channelId, {
          body: rendered.body,
          html: rendered.html,
          mentions: rendered.mentions,
          mentionRoom: rendered.mentionRoom,
          replyTo,
        })
        this.pushResult(id, rendered.body)
      }

      for (const [index, media] of rendered.media.entries()) {
        const id = await this.bot.connection.sendMedia(
          this.channelId,
          await this.loadMedia(media, index === 0 ? replyTo : undefined),
        )
        this.pushResult(id, `<${media.msgtype.slice(2)}/>`)
      }
    } catch (error) {
      this.errors.push(error as Error)
    }
  }
}
