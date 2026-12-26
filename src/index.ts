import type { MatrixEvent } from './client/events.ts'

export * from './adapter.ts'
export * from './bot.ts'
export { MatrixBot as default } from './bot.ts'
export * from './config.ts'

declare module '@satorijs/core' {
  interface Session {
    matrix?: MatrixEvent<any>
  }
}
