import type { Context, Universal } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'
import { type CommandDescriptionContent, commandStateKey, encodeCommandDescription } from '../translation/commands.ts'

/** koishi / satori 在有指令变化时调用，把描述发布到所有已加入房间 */
export async function botUpdateCommands<C extends Context>(this: MatrixBot<C>, commands: Universal.Command[]) {
  if (this.config.advertiseCommands === false) return
  const descriptions = new Map<string, CommandDescriptionContent>()
  for (const command of commands) {
    if (command.name.includes('.')) continue
    for (const description of encodeCommandDescription(command)) {
      descriptions.set(commandStateKey(description.command, this.service.userId), description)
    }
  }
  this.service.setCommandDescriptions(descriptions)
  const targets = this.config.advertiseCommandsRooms?.length
    ? this.config.advertiseCommandsRooms
    : await this.service.rooms.loadJoinedRoomIds()
  for (const roomId of targets) {
    await this.publishCommandDescriptions(roomId)
  }
}
