import { createHash } from 'node:crypto'
import type { Universal } from '@satorijs/core'

/**
 * MSC4391: Simplified in-room bot commands
 * https://github.com/Gnuxie/matrix-doc/blob/gnuxie/simplified-in-room-bot-commands/proposals/4391-simplified-in-room-bot-commands.md
 *
 * 提案还未稳定，按 spec 要求使用 unstable prefix。
 */
export const COMMAND_DESCRIPTION_EVENT = 'org.matrix.msc4391.command_description'
export const COMMAND_BLOCK = 'org.matrix.msc4391.command'
/** 等提案稳定后改成 m.bot.command_description / m.bot.command */
export const STABLE_COMMAND_DESCRIPTION_EVENT = 'm.bot.command_description'
export const STABLE_COMMAND_BLOCK = 'm.bot.command'

// #region 类型 schema

export type PrimitiveType =
  | 'string'
  | 'integer'
  | 'boolean'
  | 'user_id'
  | 'server_name'
  | 'room_alias'
  | 'room_id'
  | 'event_id'

export interface PrimitiveSchema {
  schema_type: 'primitive'
  type: PrimitiveType
}

export interface ArraySchema {
  schema_type: 'array'
  items: PrimitiveSchema | UnionSchema | LiteralSchema
}

export interface UnionSchema {
  schema_type: 'union'
  variants: (PrimitiveSchema | LiteralSchema)[]
}

export interface LiteralSchema {
  schema_type: 'literal'
  value: string | number | boolean
  literal_type: 'string' | 'integer' | 'boolean'
}

export type TypeSchema = PrimitiveSchema | ArraySchema | UnionSchema | LiteralSchema

/** MSC1767 Extensible Events 的 m.text 块 */
export interface TextBlock {
  'm.text': { body: string }[]
}

export interface CommandParameter {
  key: string
  schema: TypeSchema
  description?: TextBlock
  optional?: boolean
}

export interface CommandDescriptionContent {
  command: string
  description?: TextBlock
  parameters?: CommandParameter[]
}

/** room_id / event_id 类型的实际取值 */
export interface RoomReference {
  room_id: string
  via?: string[]
  event_id?: string
  type?: string
}

// #endregion

/**
 * 提案要求：padded base64 的 sha256(command + mxid)。
 * 用于让不同 bot 的命令描述互不冲突。
 */
export function commandStateKey(command: string, userId: string): string {
  return createHash('sha256').update(command + userId).digest('base64')
}

/** satori 的参数类型是自由字符串（koishi 允许自定义解析器），这里做保守映射 */
export function mapArgumentType(type?: string): TypeSchema {
  const name = (type ?? 'string').toLowerCase().replace(/\[\]$/, '')
  const schema: PrimitiveSchema = { schema_type: 'primitive', type: 'string' }
  switch (name) {
    case 'number':
    case 'integer':
    case 'natural':
    case 'positive':
    case 'percent':
      schema.type = 'integer'
      return schema
    case 'boolean':
      schema.type = 'boolean'
      return schema
    case 'user':
    case 'user_id':
      schema.type = 'user_id'
      return schema
    case 'channel':
    case 'room':
    case 'room_id':
      schema.type = 'room_id'
      return schema
    default:
      return schema
  }
}

function textBlock(description?: string): TextBlock | undefined {
  if (!description) return undefined
  return { 'm.text': [{ body: description }] }
}

/** satori 的 Universal.Command 是嵌套结构，子指令会被拆成独立的描述项 */
export function encodeCommandDescription(command: Universal.Command): CommandDescriptionContent[] {
  const result: CommandDescriptionContent[] = []

  const visit = (current: Universal.Command, prefix: string) => {
    const name = prefix ? `${prefix} ${current.name}` : current.name
    result.push({
      command: name,
      description: textBlock(current.description?.[''] as string | undefined),
      parameters: current.arguments?.length
        ? current.arguments.map((arg) => ({
            key: arg.name,
            schema: mapArgumentType(arg.type),
            description: textBlock(arg.description?.[''] as string | undefined),
            ...(arg.required === false ? { optional: true } : {}),
          }))
        : undefined,
    })
    for (const child of current.children ?? []) visit(child, name)
  }

  visit(command, '')
  return result
}

// #endregion

// #region 命令调用（接收侧）

export interface BotCommandBlock {
  command: string
  arguments?: Record<string, unknown>
}

function renderArgumentValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(renderArgumentValue).filter(Boolean).join(' ')
  if (typeof value === 'object') {
    const reference = value as RoomReference
    // room_id / event_id 对象：优先 event_id，其次 room_id
    if (reference.event_id) return reference.event_id
    if (reference.room_id) return reference.room_id
  }
  return ''
}

/** 把 MSC4391 的参数对象还原成一行命令文本的参数部分 */
export function renderCommandArguments(arguments_: Record<string, unknown> = {}): string {
  return Object.values(arguments_)
    .map(renderArgumentValue)
    .filter((value) => value.length > 0)
    .join(' ')
}

export function readCommandBlock(content: Record<string, any>): BotCommandBlock | undefined {
  const block = content?.[COMMAND_BLOCK] ?? content?.[STABLE_COMMAND_BLOCK]
  if (!block || typeof block.command !== 'string' || !block.command.trim()) return
  return block as BotCommandBlock
}

// #endregion
