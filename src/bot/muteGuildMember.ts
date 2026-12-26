import type { Context } from '@satorijs/core'

import type { MatrixBot } from '../bot.ts'

/** Matrix 没有临时静音，把对方权限压到 events_default 以下即可 */
export async function botMuteGuildMember<C extends Context>(this: MatrixBot<C>, guildId: string, userId: string) {
  await this.service.setPowerLevel(guildId, userId, -1)
}
