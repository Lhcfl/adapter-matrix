import { Bot, type Context } from '@satorijs/core'

import { MatrixAdapter } from './adapter.ts'
import { botAcceptInvite } from './bot/acceptInvite.ts'
import { botCreateDirectChannel } from './bot/createDirectChannel.ts'
import { botCreateMessage } from './bot/createMessage.ts'
import { botCreateReaction } from './bot/createReaction.ts'
import { botCreateUpload } from './bot/createUpload.ts'
import { botDeleteMessage } from './bot/deleteMessage.ts'
import { botDeleteReaction } from './bot/deleteReaction.ts'
import { botDisposeMediaRoute } from './bot/disposeMediaRoute.ts'
import { botEditMessage } from './bot/editMessage.ts'
import { botEntities } from './bot/entities.ts'
import { botGetChannel } from './bot/getChannel.ts'
import { botGetChannelList } from './bot/getChannelList.ts'
import { botGetFriendList } from './bot/getFriendList.ts'
import { botGetGuild } from './bot/getGuild.ts'
import { botGetGuildList } from './bot/getGuildList.ts'
import { botGetGuildMember } from './bot/getGuildMember.ts'
import { botGetGuildMemberList } from './bot/getGuildMemberList.ts'
import { botGetLogin } from './bot/getLogin.ts'
import { botGetMessage } from './bot/getMessage.ts'
import { botGetMessageList } from './bot/getMessageList.ts'
import { botGetSpaceChildren } from './bot/getSpaceChildren.ts'
import { botGetUser } from './bot/getUser.ts'
import { botHandleGuildRequest } from './bot/handleGuildRequest.ts'
import { botInitialize } from './bot/initialize.ts'
import { botIsBotUser } from './bot/isBotUser.ts'
import { botIsSpace } from './bot/isSpace.ts'
import { botKickGuildMember } from './bot/kickGuildMember.ts'
import { botMemberOrUndefined } from './bot/memberOrUndefined.ts'
import { MatrixMessageEncoder } from './bot/messageEncoder.ts'
import { botMuteGuildMember } from './bot/muteGuildMember.ts'
import { botPublishCommandDescriptions } from './bot/publishCommandDescriptions.ts'
import { botRecordInvite } from './bot/recordInvite.ts'
import { botRejectInvite } from './bot/rejectInvite.ts'
import { botRoomSnapshotOrFallback } from './bot/roomSnapshotOrFallback.ts'
import { botTranslateRoomEvent } from './bot/translateRoomEvent.ts'
import { botUpdateCommands } from './bot/updateCommands.ts'
import type { MatrixService } from './client/index.ts'
import type { MatrixConfig } from './config.ts'
import { MatrixConfigSchema } from './config.ts'
import type { CommandDescriptionContent } from './translation/commands.ts'

export { MatrixMessageEncoder }

export class MatrixBot<C extends Context = Context> extends Bot<C, MatrixConfig> {
  // MatrixBot 比基类多出字段，构造签名逆变检查过不去，只能显式收窄
  static MessageEncoder = MatrixMessageEncoder as unknown as typeof Bot.MessageEncoder
  static Config = MatrixConfigSchema
  static inject = ['http']

  service!: MatrixService
  /** 早于该时间戳的事件一律忽略，避免重启后回放历史消息 */
  ignoreBefore = 0
  // 以下状态字段由 bot/ 与 internal/ 下拆出的函数读写，TS 私有成员无法跨文件访问，故不标 private
  /** MSC4391 命令描述：state_key -> content */
  commandDescriptions = new Map<string, CommandDescriptionContent>()
  /** 已发布过的内容，避免每个房间重复发同样的状态事件 */
  publishedDescriptions = new Map<string, Map<string, string>>()
  /** 待处理邀请的发送者与是否直接对话；用于接受邀请后登记 m.direct */
  pendingInvites = new Map<string, { sender: string; isDirect: boolean }>()
  mediaRouteDispose?: () => boolean

  constructor(ctx: C, config: MatrixConfig) {
    super(ctx, config, 'matrix')
    ctx.plugin<MatrixBot<C>>(MatrixAdapter, this)
  }

  // 公开 API 由 bot/ 下各文件实现，这里只挂载；私有辅助见 internal/
  createMessage = botCreateMessage
  initialize = botInitialize
  disposeMediaRoute = botDisposeMediaRoute
  isBotUser = botIsBotUser
  entities = botEntities
  getLogin = botGetLogin
  roomSnapshotOrFallback = botRoomSnapshotOrFallback
  memberOrUndefined = botMemberOrUndefined
  translateRoomEvent = botTranslateRoomEvent
  getMessage = botGetMessage
  getMessageList = botGetMessageList
  editMessage = botEditMessage
  deleteMessage = botDeleteMessage
  createReaction = botCreateReaction
  deleteReaction = botDeleteReaction
  createUpload = botCreateUpload
  getUser = botGetUser
  getFriendList = botGetFriendList
  getGuild = botGetGuild
  getGuildList = botGetGuildList
  getChannel = botGetChannel
  getChannelList = botGetChannelList
  isSpace = botIsSpace
  getSpaceChildren = botGetSpaceChildren
  getGuildMemberList = botGetGuildMemberList
  getGuildMember = botGetGuildMember
  kickGuildMember = botKickGuildMember
  muteGuildMember = botMuteGuildMember
  handleGuildRequest = botHandleGuildRequest
  createDirectChannel = botCreateDirectChannel
  updateCommands = botUpdateCommands
  publishCommandDescriptions = botPublishCommandDescriptions
  recordInvite = botRecordInvite
  acceptInvite = botAcceptInvite
  rejectInvite = botRejectInvite
}
