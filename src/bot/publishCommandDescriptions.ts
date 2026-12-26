import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { COMMAND_DESCRIPTION_EVENT } from '../translation/commands.ts'

/** 把命令描述作为房间状态事件发布（MSC4391）；缓存与去重都在 service。 */
export async function botPublishCommandDescriptions<C extends Context>(this: MatrixBot<C>, roomId: string) {
  if (this.config.advertiseCommands === false) return
  const only = this.config.advertiseCommandsRooms
  if (only?.length && !only.includes(roomId)) return
  await this.service.publishCommandDescriptions(roomId, COMMAND_DESCRIPTION_EVENT)
}
