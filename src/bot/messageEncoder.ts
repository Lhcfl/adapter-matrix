import { type Context, MessageEncoder, type segment } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import type { OutboundPlan } from '../client/events.ts'
import { planMessage } from '../translation/outbound.ts'

export class MatrixMessageEncoder<C extends Context = Context> extends MessageEncoder<C, MatrixBot<C>> {
  private elements: segment[] = []

  async visit(element: segment) {
    this.elements.push(element)
  }

  async flush() {
    const elements = this.elements
    this.elements = []
    let plan: OutboundPlan
    try {
      plan = planMessage(elements)
    } catch (error) {
      this.errors.push(error as Error)
      return
    }

    try {
      const result = await this.bot.service.sender.sendPlan(this.channelId, plan)
      for (const error of result.errors) this.errors.push(error)
      const contents: string[] = []
      if (plan.text) contents.push(plan.text.body)
      for (const media of plan.media) contents.push(`<${media.msgtype.slice(2)}/>`)
      result.ids.forEach((id, index) => {
        this.results.push({ id, content: contents[index] ?? '' })
      })
    } catch (error) {
      this.errors.push(error as Error)
    }
  }
}
