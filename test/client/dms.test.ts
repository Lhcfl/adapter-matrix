import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import { DirectMessages, type DirectTransport } from '../../src/client/dms.ts'

const logger = { debug() {}, info() {}, warn() {}, error() {} }
const SELF = '@bot:hs'

function makeTransport(overrides: Partial<DirectTransport> = {}) {
  const saves: { userId: string; content: Record<string, string[]> }[] = []
  const membershipCalls: { roomId: string; userId: string }[] = []
  let created = 0
  const transport: DirectTransport = {
    async loadContent() {
      return {}
    },
    async saveContent(userId, content) {
      saves.push({ userId, content: structuredClone(content) })
    },
    async getMembership(roomId, userId) {
      membershipCalls.push({ roomId, userId })
      return 'join'
    },
    async createRoom() {
      created++
      return `!new${created}:hs`
    },
    ...overrides,
  }
  return { transport, saves, membershipCalls }
}

describe('m.direct 私聊映射', () => {
  test('update / isDirect / getRoomIds / getUsersForRoom', () => {
    const { transport } = makeTransport()
    const dms = new DirectMessages(SELF, transport)
    dms.update({
      '@alice:hs': ['!a1:hs', '!a2:hs', '!a1:hs', 123],
      '@bob:hs': ['!b1:hs'],
      '@bad:hs': 'nope',
    })
    assert.equal(dms.isDirect('!a2:hs'), true)
    assert.equal(dms.isDirect('!b1:hs'), true)
    assert.equal(dms.isDirect('!none:hs'), false)
    assert.deepEqual(dms.getUsersForRoom('!a1:hs'), ['@alice:hs'])
    assert.deepEqual(dms.getRoomsForUser('@alice:hs'), ['!a1:hs', '!a2:hs'])
    assert.deepEqual(dms.getRoomIds().sort(), ['!a1:hs', '!a2:hs', '!b1:hs'])
    const rooms = dms.getRoomsForUser('@alice:hs')
    rooms.push('!mutated:hs')
    assert.equal(dms.isDirect('!mutated:hs'), false)
  })

  test('load：404 当作空映射，其他错误只告警不清空/不抛错', async () => {
    const notFound = makeTransport({
      async loadContent() {
        throw Object.assign(new Error('not found'), { errcode: 'M_NOT_FOUND', httpStatus: 404 })
      },
    })
    const dms1 = new DirectMessages(SELF, notFound.transport)
    await dms1.load()
    assert.equal(dms1.isDirect('!x:hs'), false)

    const errors = makeTransport({
      async loadContent() {
        throw new Error('network')
      },
    })
    const dms2 = new DirectMessages(SELF, errors.transport, logger)
    await dms2.load()
    assert.deepEqual(dms2.getRoomIds(), [])
  })

  test('addDirectRoom 去重并持久化完整映射', async () => {
    const { transport, saves } = makeTransport()
    const dms = new DirectMessages(SELF, transport)
    dms.update({ '@bob:hs': ['!b:hs'] })
    await dms.addDirectRoom('@alice:hs', '!a:hs')
    await dms.addDirectRoom('@alice:hs', '!a:hs')
    assert.deepEqual(saves.length, 1)
    assert.deepEqual(saves[0], {
      userId: SELF,
      content: { '@bob:hs': ['!b:hs'], '@alice:hs': ['!a:hs'] },
    })
  })

  test('findRoomForUser 复用双方仍在房间里的私聊，清理失效项并写回', async () => {
    const { transport, saves, membershipCalls } = makeTransport({
      async getMembership(roomId, userId) {
        membershipCalls.push({ roomId, userId })
        if (roomId === '!stale:hs') return 'leave'
        return 'join'
      },
    })
    const dms = new DirectMessages(SELF, transport)
    dms.update({ '@alice:hs': ['!stale:hs', '!live:hs'] })
    assert.equal(await dms.findRoomForUser('@alice:hs'), '!live:hs')
    assert.equal(saves.length, 1)
    assert.deepEqual(saves[0]!.content, { '@alice:hs': ['!live:hs'] })
    // 双方都要在房间里：每个房间查 self 和 target
    assert.ok(membershipCalls.some((call) => call.roomId === '!live:hs' && call.userId === SELF))
    assert.ok(membershipCalls.some((call) => call.roomId === '!live:hs' && call.userId === '@alice:hs'))
  })

  test('findRoomForUser 遇到成员查询错误时保留映射，不误删 m.direct', async () => {
    const { transport, saves } = makeTransport({
      async getMembership() {
        throw new Error('network down')
      },
    })
    const dms = new DirectMessages(SELF, transport, logger)
    dms.update({ '@alice:hs': ['!keep:hs'] })
    assert.equal(await dms.findRoomForUser('@alice:hs'), '!keep:hs')
    assert.equal(saves.length, 0)
  })

  test('findRoomForUser 没有可用房间时删除映射项', async () => {
    const { transport, saves } = makeTransport({
      async getMembership() {
        return 'leave'
      },
    })
    const dms = new DirectMessages(SELF, transport)
    dms.update({ '@alice:hs': ['!dead:hs'] })
    assert.equal(await dms.findRoomForUser('@alice:hs'), undefined)
    assert.deepEqual(saves[0]!.content, {})
  })

  test('ensureDirectRoom 复用已有，没有则创建并登记', async () => {
    const { transport, saves } = makeTransport()
    const dms = new DirectMessages(SELF, transport)
    dms.update({ '@alice:hs': ['!existing:hs'] })
    assert.equal(await dms.ensureDirectRoom('@alice:hs'), '!existing:hs')
    assert.equal(saves.length, 0)

    assert.equal(await dms.ensureDirectRoom('@carol:hs'), '!new1:hs')
    assert.equal(saves.length, 1)
    assert.deepEqual(saves[0]!.content['@carol:hs'], ['!new1:hs'])
  })
})
