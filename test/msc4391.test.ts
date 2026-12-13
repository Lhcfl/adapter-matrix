import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import {
  COMMAND_BLOCK,
  COMMAND_DESCRIPTION_EVENT,
  commandStateKey,
  encodeCommandDescription,
  mapArgumentType,
  readCommandBlock,
  renderCommandArguments,
  STABLE_COMMAND_BLOCK,
} from '../src/msc4391.ts'
import { h } from '@satorijs/core'

import { decodeSession } from '../src/decoder.ts'

describe('MSC4391 命令描述', () => {
  test('常量用 unstable prefix', () => {
    assert.equal(COMMAND_DESCRIPTION_EVENT, 'org.matrix.msc4391.command_description')
    assert.equal(COMMAND_BLOCK, 'org.matrix.msc4391.command')
  })

  test('state_key 是 padded base64(sha256(command + mxid))', () => {
    // 期望值由 `sha256('ban' + '@bot:example.org')` 的 base64 独立算出
    assert.equal(commandStateKey('ban', '@bot:example.org'), 'DMHYfszXiVASgljWVjq0R4QQmS3HsqRiAnKRh9e14dY=')
  })

  test('不同 bot 的命令互不冲突', () => {
    assert.notEqual(commandStateKey('ban', '@a:hs'), commandStateKey('ban', '@b:hs'))
  })

  test('参数类型映射', () => {
    assert.deepEqual(mapArgumentType('text'), { schema_type: 'primitive', type: 'string' })
    assert.deepEqual(mapArgumentType('string'), { schema_type: 'primitive', type: 'string' })
    assert.deepEqual(mapArgumentType('number'), { schema_type: 'primitive', type: 'integer' })
    assert.deepEqual(mapArgumentType('boolean'), { schema_type: 'primitive', type: 'boolean' })
    assert.deepEqual(mapArgumentType('user'), { schema_type: 'primitive', type: 'user_id' })
    assert.deepEqual(mapArgumentType('channel'), { schema_type: 'primitive', type: 'room_id' })
    assert.deepEqual(mapArgumentType(undefined), { schema_type: 'primitive', type: 'string' })
  })

  test('把 satori 指令树编码成描述，子指令是独立的 command', () => {
    const descriptions = encodeCommandDescription({
      name: 'rooms',
      description: { '': '房间管理' },
      arguments: [],
      options: [],
      children: [
        {
          name: 'add',
          description: { '': '添加房间' },
          arguments: [
            { name: 'target_room', description: { '': '房间 ID' }, type: 'channel', required: true },
            { name: 'note', description: { '': '备注' }, type: 'text', required: false },
          ],
          options: [],
          children: [],
        },
      ],
    } as any)

    assert.deepEqual(descriptions.map((d) => d.command), ['rooms', 'rooms add'])
    const add = descriptions[1]!
    assert.deepEqual(add.description, { 'm.text': [{ body: '添加房间' }] })
    assert.deepEqual(add.parameters![0], {
      key: 'target_room',
      schema: { schema_type: 'primitive', type: 'room_id' },
      description: { 'm.text': [{ body: '房间 ID' }] },
    })
    assert.equal(add.parameters![1]!.optional, true)
  })
})

describe('MSC4391 命令调用解析', () => {
  test('参数还原成命令文本', () => {
    assert.equal(renderCommandArguments({
      target_room: { room_id: '!room:example.org', via: ['example.org'] },
      timeout_seconds: 42,
      apply_to_policy: true,
      target_users: ['@alice:example.org', '@bob:example.org'],
    }), '!room:example.org 42 true @alice:example.org @bob:example.org')
  })

  test('event_id 优先于 room_id', () => {
    assert.equal(renderCommandArguments({ ref: { room_id: '!r:hs', event_id: '$e' } }), '$e')
  })

  test('读 unstable 与 stable 两种内容块', () => {
    assert.deepEqual(readCommandBlock({ [COMMAND_BLOCK]: { command: 'ban' } }), { command: 'ban' })
    assert.deepEqual(readCommandBlock({ [STABLE_COMMAND_BLOCK]: { command: 'ban' } }), { command: 'ban' })
    assert.equal(readCommandBlock({ [COMMAND_BLOCK]: { command: '  ' } }), undefined)
    assert.equal(readCommandBlock({}), undefined)
  })
})

describe('MSC4391 与 session 的对接', () => {
  const bot = {
    userId: '@linquebot:example.org',
    ctx: { bots: [] },
    connection: { mediaUrl: (mxc?: string) => mxc, isDirect: () => false, stateEvent: async () => undefined },
    logger: { warn() {}, debug() {}, info() {}, error() {} },
    getMessage: async () => ({ id: '$m1', content: 'x', user: { id: '@bob:example.org' } }),
    resolveMember: async () => undefined,
    invalidateMembers: () => {},
    session: () => {
      const session: any = { event: {}, setInternal() { return session } }
      Object.defineProperty(session, 'content', {
        get() { return session.event.message?.elements?.join('') },
        set(value: string) {
          session.event.message ??= {}
          session.event.message.elements = h.parse(value)
        },
      })
      return session
    },
  } as any

  function commandEvent(content: Record<string, unknown>) {
    return {
      type: 'm.room.message',
      event_id: '$cmd',
      sender: '@linca:example.org',
      origin_server_ts: 1,
      content: { msgtype: 'm.text', ...content },
    } as any
  }

  test('命令块被转成 @提及 + 命令文本（不依赖前缀）', async () => {
    const session: any = await decodeSession(bot, '!room:example.org', commandEvent({
      [COMMAND_BLOCK]: {
        command: 'act',
        arguments: { action: '拍了拍' },
      },
      'm.mentions': { user_ids: ['@linquebot:example.org'] },
    }))
    assert.equal(session.content, '<at id="@linquebot:example.org"/> act 拍了拍')
    assert.equal(session.type, 'message')
    assert.equal(session.messageId, '$cmd')
  })

  test('body 可以省略（MSC 允许）', async () => {
    const event = commandEvent({ [COMMAND_BLOCK]: { command: 'ping' } })
    delete (event.content as any).body
    const session: any = await decodeSession(bot, '!room:example.org', event)
    assert.equal(session.content, '<at id="@linquebot:example.org"/> ping')
  })

  test('明确 @ 了别人时不抢这条命令', async () => {
    const session: any = await decodeSession(bot, '!room:example.org', commandEvent({
      [COMMAND_BLOCK]: { command: 'act' },
      'm.mentions': { user_ids: ['@other:example.org'] },
    }))
    assert.equal(session, undefined)
  })

  test('没有命令块时走普通消息解析', async () => {
    const session: any = await decodeSession(bot, '!room:example.org', commandEvent({ body: '你好' }))
    assert.equal(session.content, '你好')
  })
})

describe('MSC4391 命令块 + 引用回复', () => {
  const calls: string[] = []
  const bot = {
    userId: '@linquebot:example.org',
    ctx: { bots: [] },
    connection: { mediaUrl: (mxc?: string) => mxc, isDirect: () => false, stateEvent: async () => undefined },
    logger: { warn() {}, debug() {}, info() {}, error() {} },
    getMessage: async (roomId: string, eventId: string) => {
      calls.push(`${roomId}/${eventId}`)
      return { id: eventId, content: '被回复的消息', user: { id: '@bob:example.org' } }
    },
    resolveMember: async () => undefined,
    invalidateMembers: () => {},
    session: () => {
      const session: any = { event: {}, setInternal() { return session } }
      Object.defineProperty(session, 'content', {
        get() { return session.event.message?.elements?.join('') },
        set(value: string) {
          session.event.message ??= {}
          session.event.message.elements = h.parse(value)
        },
      })
      return session
    },
  } as any

  test('命令块也解析 m.in_reply_to（/act 依赖这个）', async () => {
    calls.length = 0
    const session: any = await decodeSession(bot, '!room:example.org', {
      type: 'm.room.message',
      event_id: '$cmd',
      sender: '@linca:example.org',
      origin_server_ts: 1,
      content: {
        body: '/act 喵',
        msgtype: 'm.text',
        'm.mentions': { user_ids: ['@linquebot:example.org'] },
        'm.relates_to': { 'm.in_reply_to': { event_id: '$m1' } },
        [COMMAND_BLOCK]: { command: 'act', arguments: { action: '喵' } },
      },
    } as any)

    assert.equal(session.content, '<at id="@linquebot:example.org"/> act 喵')
    assert.equal(session.event.message.quote.id, '$m1')
    assert.equal(session.event.message.quote.user.id, '@bob:example.org')
    assert.deepEqual(calls, ['!room:example.org/$m1'])
  })
})
