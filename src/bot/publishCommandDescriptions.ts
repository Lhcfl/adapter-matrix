import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { COMMAND_DESCRIPTION_EVENT } from '../translation/commands.ts'

/**
 * 把命令描述作为房间状态事件发布（MSC4391 要求 command_description 是状态事件）。
 * 没有权限发送状态事件时只打日志，不影响其他功能。
 */
export async function botPublishCommandDescriptions<C extends Context>(this: MatrixBot<C>, roomId: string) {
  if (this.config.advertiseCommands === false) return
  if (!this.commandDescriptions.size) return
  const only = this.config.advertiseCommandsRooms
  if (only?.length && !only.includes(roomId)) return
  const published = this.publishedDescriptions.get(roomId) ?? new Map<string, string>()
  this.publishedDescriptions.set(roomId, published)

  // 先确认有权限写状态事件，避免每个房间都撞一次 M_FORBIDDEN
  const levels = await this.service.getPowerLevels(roomId).catch(() => undefined)
  if (levels) {
    const required = levels.events?.[COMMAND_DESCRIPTION_EVENT] ?? levels.state_default ?? 50
    const mine = levels.users?.[this.service.userId] ?? levels.users_default ?? 0
    if (mine < required) {
      this.logger.debug('skip command descriptions in %s: power level %d < %d', roomId, mine, required)
      return
    }
  }

  for (const [stateKey, content] of this.commandDescriptions) {
    const serialized = JSON.stringify(content)
    if (published.get(stateKey) === serialized) continue
    try {
      await this.service.sendStateEvent(
        roomId,
        COMMAND_DESCRIPTION_EVENT,
        stateKey,
        content as unknown as Record<string, unknown>,
      )
      published.set(stateKey, serialized)
    } catch (error: any) {
      this.logger.debug(
        'failed to publish command description %s in %s: %s',
        content.command,
        roomId,
        error?.errcode ?? error,
      )
      // 通常是没权限，别为每个命令都打一遍
      break
    }
  }
}
