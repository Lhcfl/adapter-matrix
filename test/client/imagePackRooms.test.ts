import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import { ImagePackRooms, type ImagePackRoomsTransport } from '../../src/client/imagePackRooms.ts'
import type { ImagePackRoomsContent } from '../../src/msc/msc2545.ts'

function makeTransport(initial: unknown = {}) {
  const saved: ImagePackRoomsContent[] = []
  const transport: ImagePackRoomsTransport = {
    async loadContent() {
      return initial
    },
    async saveContent(_userId, content) {
      saved.push(content)
    },
  }
  return { transport, saved }
}

describe('ImagePackRooms（MSC2545 m.image_pack.rooms）', () => {
  test('加载并归一化账号数据，查询房间/state_key', async () => {
    const { transport } = makeTransport({
      rooms: { '!room:hs': { '': {}, pack: { foo: 1 }, bad: [] } },
    })
    const rooms = new ImagePackRooms('@bot:hs', transport)
    await rooms.load()
    assert.deepEqual(rooms.getRoomIds(), ['!room:hs'])
    assert.deepEqual(rooms.getStateKeys('!room:hs'), ['', 'pack'])
    assert.equal(rooms.isRoomEnabled('!room:hs'), true)
    assert.equal(rooms.has('!room:hs', ''), true)
    assert.equal(rooms.has('!room:hs', 'bad'), false)
    assert.deepEqual(rooms.getContent(), { rooms: { '!room:hs': { '': {}, pack: { foo: 1 } } } })
  })

  test('update 处理 account data 推送；add/remove 写回', async () => {
    const { transport, saved } = makeTransport({ rooms: {} })
    const rooms = new ImagePackRooms('@bot:hs', transport)
    await rooms.load()
    rooms.update({ rooms: { '!a:hs': { p1: {} } } })
    assert.equal(rooms.has('!a:hs', 'p1'), true)

    await rooms.add('!a:hs', 'p2')
    assert.deepEqual(saved.at(-1), { rooms: { '!a:hs': { p1: {}, p2: {} } } })
    await rooms.add('!a:hs', 'p2')
    assert.equal(saved.length, 1)

    await rooms.remove('!a:hs', 'p1')
    assert.deepEqual(saved.at(-1), { rooms: { '!a:hs': { p2: {} } } })
    await rooms.remove('!a:hs', 'p2')
    assert.deepEqual(saved.at(-1), { rooms: {} })
  })
})
