import { Adapter, type Context, h, type Universal } from '@satorijs/core'

import type { MatrixBot } from './bot.ts'
import type { MatrixEvent, MyMembershipPayload, RoomMemberContent } from './client/events.ts'
import { type InboundDraft, translateInvite, translateMyMembership } from './translation/inbound.ts'

/** 只负责把 client 的规范化事件接到 translation 上，再派发 Satori Session。 */
export class MatrixAdapter<C extends Context = Context> extends Adapter<C, MatrixBot<C>> {
  static reusable = true

  bot: MatrixBot<C>

  constructor(ctx: C, bot: MatrixBot<C>) {
    super(ctx)
    this.bot = bot
  }

  async connect(bot: MatrixBot<C>): Promise<void> {
    await bot.initialize(async (bot) => {
      await bot.service.start({
        onTimeline: (roomId, event) => this.handleRoomEvent(roomId, event),
        onState: (roomId, event) => this.handleRoomEvent(roomId, event),
        onInvite: (roomId, event) => this.handleInvite(roomId, event),
        onMyMembership: (payload) => this.handleMyMembership(payload),
      })
    })
  }

  async disconnect(bot: MatrixBot<C>): Promise<void> {
    try {
      await bot.service?.stop()
    } finally {
      bot.disposeMediaRoute()
    }
  }

  private async handleRoomEvent(roomId: string, event: MatrixEvent<any>): Promise<void> {
    try {
      const draft = await this.bot.translateRoomEvent(roomId, event)
      if (draft) this.dispatchDraft(draft, event)
    } catch (error) {
      this.bot.logger.warn('failed to dispatch %s in %s: %s', event.type, roomId, (error as Error)?.message ?? error)
    }
  }

  private async handleInvite(roomId: string, event: MatrixEvent<RoomMemberContent>): Promise<void> {
    this.bot.recordInvite(roomId, event)
    const draft = translateInvite(roomId, event, this.bot.service.userId)
    this.dispatchDraft(draft, event)
    if (this.bot.config.autoJoin) {
      void this.bot.acceptInvite(roomId).catch((error) => {
        this.bot.logger.warn('failed to join %s: %s', roomId, (error as Error)?.message ?? error)
      })
    }
  }

  private async handleMyMembership(payload: MyMembershipPayload): Promise<void> {
    if (payload.initial) return
    const draft = translateMyMembership(
      payload.roomId,
      payload.event,
      this.bot.service.userId,
      payload.membership,
      payload.prevMembership,
    )
    if (draft) this.dispatchDraft(draft, payload.event)
    if (payload.membership === 'join' && payload.prevMembership !== 'join') {
      void this.bot.publishCommandDescriptions(payload.roomId)
    }
  }

  private dispatchDraft(draft: InboundDraft, event?: MatrixEvent<any>): void {
    const session = this.bot.session()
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
    this.bot.dispatch(session)
  }
}
