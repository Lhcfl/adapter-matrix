import type { MatrixEvent, RoomMemberContent } from './types.ts'

export * from './bot.ts'
export * from './connection.ts'
export * from './debug.ts'
export * from './decoder.ts'
export * from './encoder.ts'
export * from './msc4391.ts'
export * from './renderer.ts'
export * from './types.ts'
export { MatrixBot as default } from './bot.ts'

declare module '@satorijs/core' {
  interface Session {
    matrix?: MatrixEvent
    matrixMember?: RoomMemberContent
  }
}
