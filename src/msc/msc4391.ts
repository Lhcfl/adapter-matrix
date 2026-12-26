import type { BotCommandBlock, CommandDescriptionContent } from '../translation/commands.ts'
import { defineMSC } from './index.ts'

export const msc4391 = defineMSC({
  id: 'MSC4391',
  description: 'Simplified in-room bot commands: command descriptions as state events and command blocks in messages',
  stable: false,
  prefixs: {
    command_description: {
      stable: 'm.bot.command_description',
      unstable: 'org.matrix.msc4391.command_description',
    },
    command: {
      stable: 'm.bot.command',
      unstable: 'org.matrix.msc4391.command',
    },
  } as const,

  parser(raw: Record<string, any> | undefined): BotCommandBlock | undefined {
    const block = raw?.[msc4391.prefix.command]
    if (!block || typeof block.command !== 'string' || !block.command.trim()) return undefined
    return block as BotCommandBlock
  },
  generator(content: CommandDescriptionContent): CommandDescriptionContent {
    return content
  },
})
