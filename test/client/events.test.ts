import assert from 'node:assert/strict'
import { MatrixEvent } from 'matrix-js-sdk'
import { describe, test } from 'vitest'

import { toRawEvent } from '../../src/client/events.ts'

describe('toRawEvent（matrix-js-sdk 事件快照）', () => {
  test('还原 raw 字段并补 room_id', () => {
    const event = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$e1',
      sender: '@alice:example.org',
      origin_server_ts: 42,
      content: { msgtype: 'm.text', body: 'hi' },
    })
    const raw = toRawEvent(event, '!room:example.org')
    assert.equal(raw.type, 'm.room.message')
    assert.equal(raw.event_id, '$e1')
    assert.equal(raw.sender, '@alice:example.org')
    assert.equal(raw.origin_server_ts, 42)
    assert.equal(raw.room_id, '!room:example.org')
    assert.equal(raw.content.body, 'hi')
  })

  test('深拷贝 content / unsigned，后续 SDK 原地修改不污染快照', () => {
    const event = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$e2',
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      origin_server_ts: 43,
      content: { msgtype: 'm.text', body: 'original' },
      unsigned: { age: 5 },
    })
    const raw = toRawEvent(event)
    delete (event.event.content as any).body
    ;(event.event.unsigned as any).age = 99
    assert.equal(raw.content.body, 'original')
    assert.equal(raw.unsigned.age, 5)
  })

  test('invite_state 里的 stripped 事件也能还原（缺 event_id）', () => {
    const event = new MatrixEvent({
      type: 'm.room.member',
      state_key: '@bot:example.org',
      sender: '@alice:example.org',
      content: { membership: 'invite', reason: 'come in' },
    })
    const raw = toRawEvent(event, '!invite:example.org')
    assert.equal(raw.event_id, '')
    assert.equal(raw.room_id, '!invite:example.org')
    assert.equal(raw.state_key, '@bot:example.org')
    assert.equal(raw.content.membership, 'invite')
    assert.equal(raw.content.reason, 'come in')
  })
})
