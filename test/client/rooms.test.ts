import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import type { MatrixEvent } from '../../src/client/events.ts'
import { powerLevelOf, type RoomDataSource, RoomDirectory } from '../../src/client/rooms.ts'

function stateEvent(type: string, stateKey: string, content: unknown): MatrixEvent<any> {
  return {
    type,
    event_id: `$ev-${type}-${stateKey}`,
    room_id: '!room:hs',
    sender: '@alice:hs',
    origin_server_ts: 1,
    state_key: stateKey,
    content,
  }
}

function baseState(): MatrixEvent<any>[] {
  return [
    stateEvent('m.room.create', '', { type: 'm.space' }),
    stateEvent('m.room.name', '', { name: 'My Space' }),
    stateEvent('m.room.topic', '', { topic: 'topic' }),
    stateEvent('m.room.avatar', '', { url: 'mxc://hs/av' }),
    stateEvent('m.room.power_levels', '', { users: { '@alice:hs': 100 }, users_default: 0 }),
    stateEvent('m.room.member', '@alice:hs', { membership: 'join', displayname: 'Alice', avatar_url: 'mxc://hs/a' }),
    stateEvent('m.room.member', '@bob:hs', { membership: 'leave', displayname: 'Bob' }),
    stateEvent('m.space.child', '!child1:hs', { via: ['hs'], order: 'b' }),
    stateEvent('m.space.child', '!child2:hs', { via: ['hs'], order: 'a' }),
    stateEvent('m.room.encryption', '', { algorithm: 'm.megolm.v1.aes-sha2' }),
  ]
}

function makeSource(states: Record<string, MatrixEvent<any>[]> = { '!room:hs': baseState() }) {
  let joined = ['!room:hs']
  const stateCalls: string[] = []
  const joinedCalls: number[] = []
  const source: RoomDataSource = {
    async fetchJoinedRoomIds() {
      joinedCalls.push(1)
      return [...joined]
    },
    async fetchRoomState(roomId) {
      stateCalls.push(roomId)
      const events = states[roomId]
      if (!events) throw new Error(`no state for ${roomId}`)
      return events
    },
  }
  return {
    source,
    stateCalls,
    joinedCalls,
    setJoined(ids: string[]) {
      joined = ids
    },
  }
}

describe('RoomDirectory 缓存', () => {
  test('按需拉整房间状态并生成快照/成员/权限/空间子房间', async () => {
    const { source, stateCalls } = makeSource()
    const rooms = new RoomDirectory(source)
    const snapshot = await rooms.getRoomSnapshot('!room:hs')
    assert.equal(snapshot.name, 'My Space')
    assert.equal(snapshot.topic, 'topic')
    assert.equal(snapshot.avatarUrl, 'mxc://hs/av')
    assert.equal(snapshot.isSpace, true)
    assert.equal(snapshot.encryptionEnabled, true)
    assert.equal(snapshot.powerLevels.users?.['@alice:hs'], 100)
    assert.deepEqual(
      snapshot.spaceChildren.map((child) => child.roomId),
      ['!child2:hs', '!child1:hs'],
    )
    assert.deepEqual(stateCalls, ['!room:hs'])

    const alice = await rooms.getMember('!room:hs', '@alice:hs')
    assert.equal(alice?.displayname, 'Alice')
    assert.equal(alice?.membership, 'join')
    assert.equal(await rooms.getMember('!room:hs', '@nobody:hs'), undefined)
    assert.equal(await rooms.getPowerLevel('!room:hs', '@alice:hs'), 100)
    assert.equal(await rooms.getPowerLevel('!room:hs', '@bob:hs'), 0)
    assert.equal(await rooms.isSpace('!room:hs'), true)
    assert.deepEqual(stateCalls, ['!room:hs'])
  })

  test('并发访问合并成一次状态请求', async () => {
    const { source, stateCalls } = makeSource()
    const rooms = new RoomDirectory(source)
    const [a, b, c] = await Promise.all([
      rooms.getRoomSnapshot('!room:hs'),
      rooms.getMember('!room:hs', '@alice:hs'),
      rooms.getMembers('!room:hs'),
    ])
    assert.equal(a.name, 'My Space')
    assert.equal(b?.displayname, 'Alice')
    assert.equal(c.length, 2)
    assert.deepEqual(stateCalls, ['!room:hs'])
  })

  test('applyStateEvent 更新已加载缓存：名称/成员/权限/空间子房间增删', async () => {
    const { source, stateCalls } = makeSource()
    const rooms = new RoomDirectory(source)
    await rooms.getRoomSnapshot('!room:hs')

    rooms.applyStateEvent('!room:hs', stateEvent('m.room.name', '', { name: 'Renamed' }))
    rooms.applyStateEvent(
      '!room:hs',
      stateEvent('m.room.member', '@alice:hs', { membership: 'leave', displayname: 'Alice2' }),
    )
    rooms.applyStateEvent('!room:hs', stateEvent('m.room.power_levels', '', { users: { '@alice:hs': 50 } }))
    rooms.applyStateEvent('!room:hs', stateEvent('m.space.child', '!child3:hs', { via: ['hs'] }))
    rooms.applyStateEvent('!room:hs', stateEvent('m.space.child', '!child1:hs', {}))

    const snapshot = await rooms.getRoomSnapshot('!room:hs')
    assert.equal(snapshot.name, 'Renamed')
    assert.equal((await rooms.getMember('!room:hs', '@alice:hs'))?.membership, 'leave')
    assert.equal((await rooms.getMember('!room:hs', '@alice:hs'))?.displayname, 'Alice2')
    assert.equal(await rooms.getPowerLevel('!room:hs', '@alice:hs'), 50)
    assert.deepEqual(
      snapshot.spaceChildren.map((child) => child.roomId),
      ['!child2:hs', '!child3:hs'],
    )
    assert.deepEqual(stateCalls, ['!room:hs'])
  })

  test('未加载房间的状态事件不创建半成品缓存，之后仍按需拉取', async () => {
    const { source, stateCalls } = makeSource()
    const rooms = new RoomDirectory(source)
    rooms.applyStateEvent('!room:hs', stateEvent('m.room.name', '', { name: 'Early' }))
    assert.equal(rooms.getCachedRoomSnapshot('!room:hs'), undefined)
    assert.equal((await rooms.getRoomSnapshot('!room:hs')).name, 'My Space')
    assert.deepEqual(stateCalls, ['!room:hs'])
  })

  test('invalidate 后重新拉取状态', async () => {
    const { source, stateCalls } = makeSource()
    const rooms = new RoomDirectory(source)
    await rooms.getRoomSnapshot('!room:hs')
    rooms.invalidate('!room:hs')
    assert.equal(rooms.getCachedRoomSnapshot('!room:hs'), undefined)
    await rooms.getRoomSnapshot('!room:hs')
    assert.deepEqual(stateCalls, ['!room:hs', '!room:hs'])
  })

  test('isDirect 查询函数动态决定快照/频道类型', async () => {
    const { source } = makeSource()
    let direct = false
    const rooms = new RoomDirectory(source, { isDirect: () => direct })
    assert.equal((await rooms.getRoomSnapshot('!room:hs')).isDirect, false)
    direct = true
    assert.equal((await rooms.getRoomSnapshot('!room:hs')).isDirect, true)
  })

  test('joined 房间集合加载与本地增删', async () => {
    const { source, joinedCalls } = makeSource()
    const rooms = new RoomDirectory(source)
    assert.deepEqual(await rooms.loadJoinedRoomIds(), ['!room:hs'])
    assert.equal(rooms.hasJoined('!room:hs'), true)
    rooms.markLeft('!room:hs')
    assert.equal(rooms.hasJoined('!room:hs'), false)
    rooms.markJoined('!new:hs')
    assert.deepEqual(rooms.getJoinedRoomIds(), ['!new:hs'])
    assert.equal(joinedCalls.length, 1)
  })

  test('状态拉取失败会抛出，不缓存半成品', async () => {
    const { source } = makeSource({})
    const rooms = new RoomDirectory(source)
    await assert.rejects(rooms.getRoomSnapshot('!missing:hs'), /no state/)
    assert.equal(rooms.getCachedRoomSnapshot('!missing:hs'), undefined)
  })

  test('MSC2545 缓存 m.room.image_pack 状态事件并在更新/删除时刷新', async () => {
    const states = {
      '!room:hs': [
        ...baseState(),
        stateEvent('m.room.image_pack', 'cats', {
          images: { cat: { url: 'mxc://hs/cat' } },
          pack: { display_name: 'Cats', usage: ['emoticon'] },
        }),
      ],
    }
    const { source } = makeSource(states)
    const rooms = new RoomDirectory(source)
    const snapshot = await rooms.getRoomSnapshot('!room:hs')
    assert.equal(snapshot.imagePacks?.length, 1)
    assert.equal(snapshot.imagePacks?.[0]?.stateKey, 'cats')
    assert.equal((await rooms.getImagePacks('!room:hs')).length, 1)
    assert.deepEqual(await rooms.getImagePack('!room:hs', 'cats'), {
      images: { cat: { url: 'mxc://hs/cat' } },
      pack: { display_name: 'Cats', usage: ['emoticon'] },
    })

    rooms.applyStateEvent(
      '!room:hs',
      stateEvent('m.room.image_pack', 'cats', { images: { dog: { url: 'mxc://hs/dog' } } }),
    )
    assert.deepEqual((await rooms.getImagePack('!room:hs', 'cats'))?.images, { dog: { url: 'mxc://hs/dog' } })
    rooms.applyStateEvent('!room:hs', stateEvent('m.room.image_pack', 'cats', {}))
    assert.equal(await rooms.getImagePack('!room:hs', 'cats'), undefined)
    assert.equal((await rooms.getRoomSnapshot('!room:hs')).imagePacks?.length, 0)
  })

  test('powerLevelOf 默认值', () => {
    assert.equal(powerLevelOf({}, '@u:hs'), 0)
    assert.equal(powerLevelOf({ users_default: 10 }, '@u:hs'), 10)
    assert.equal(powerLevelOf({ users_default: 10, users: { '@u:hs': 50 } }, '@u:hs'), 50)
  })
})
