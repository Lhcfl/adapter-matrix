import { type Context, MessageEncoder, type segment } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { OutboundEvent } from '../client/events.ts'
import { planMessage } from '../internal/outbound.ts'

export class MatrixMessageEncoder<C extends Context = Context> extends MessageEncoder<C, MatrixBot<C>> {
  private elements: segment[] = []

  async visit(element: segment) {
    this.elements.push(element)
  }

  async flush() {
    const elements = this.elements
    this.elements = []
    let events: OutboundEvent[]
    try {
      events = planMessage(elements)
    } catch (error) {
      this.errors.push(error as Error)
      return
    }

    try {
      const result = await this.bot.service.sender.sendEvents(this.channelId, events)
      for (const error of result.errors) this.errors.push(error)
      const contents: string[] = []
      for (const event of events) {
        if (event.media?.length) contents.push(`<${event.media[0]!.msgtype.slice(2)}/>`)
        else contents.push(String(event.content.body ?? ''))
      }
      result.ids.forEach((id, index) => {
        this.results.push({ id, content: contents[index] ?? '' })
      })
    } catch (error) {
      this.errors.push(error as Error)
    }
  }
}
