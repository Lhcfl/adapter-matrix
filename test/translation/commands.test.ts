import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { msc4391 } from '../../src/msc/msc4391.ts'
import {
  COMMAND_BLOCK,
  COMMAND_DESCRIPTION_EVENT,
  commandStateKey,
  encodeCommandDescription,
  mapArgumentType,
  readCommandBlock,
  renderCommandArguments,
} from '../../src/translation/commands.ts'

describe('MSC4391 命令描述', () => {
  test('常量用 unstable prefix', () => {
    assert.equal(COMMAND_DESCRIPTION_EVENT, 'org.matrix.msc4391.command_description')
    assert.equal(COMMAND_BLOCK, 'org.matrix.msc4391.command')
  })

  test('state_key 是 padded base64(sha256(command + mxid))', () => {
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

    assert.deepEqual(
      descriptions.map((entry) => entry.command),
      ['rooms', 'rooms add'],
    )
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
    assert.equal(
      renderCommandArguments({
        target_room: { room_id: '!room:example.org', via: ['example.org'] },
        timeout_seconds: 42,
        apply_to_policy: true,
        target_users: ['@alice:example.org', '@bob:example.org'],
      }),
      '!room:example.org 42 true @alice:example.org @bob:example.org',
    )
  })

  test('event_id 优先于 room_id', () => {
    assert.equal(renderCommandArguments({ ref: { room_id: '!r:hs', event_id: '$e' } }), '$e')
  })

  test('读当前 MSC prefix 对应的内容块（stable=false 时为 unstable）', () => {
    assert.deepEqual(readCommandBlock({ [COMMAND_BLOCK]: { command: 'ban' } }), { command: 'ban' })
    assert.equal(readCommandBlock({ [msc4391.prefixs.command.stable]: { command: 'ban' } }), undefined)
    assert.equal(readCommandBlock({ [COMMAND_BLOCK]: { command: '  ' } }), undefined)
    assert.equal(readCommandBlock({}), undefined)
  })
})
