import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ClientEvent, RoomEvent, RoomStateEvent, SyncState } from 'matrix-js-sdk'
import { describe, test } from 'vitest'

import type { MatrixEvent, SyncEventHandlers } from '../../src/client/events.ts'
import { Storage } from '../../src/client/storage.ts'
import { SyncService } from '../../src/client/sync.ts'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

function sdkEvent(raw: MatrixEvent<any>) {
  return {
    event: raw,
    getType: () => raw.type,
    getSender: () => raw.sender,
    getTs: () => raw.origin_server_ts,
    getId: () => raw.event_id,
    getRoomId: () => raw.room_id,
    isState: () => raw.state_key !== undefined,
  }
}

function rawTimeline(eventId: string, ts: number, extra: Partial<MatrixEvent<any>> = {}): MatrixEvent<any> {
  return {
    type: 'm.room.message',
    event_id: eventId,
    room_id: '!r:hs',
    sender: '@alice:hs',
    origin_server_ts: ts,
    content: { msgtype: 'm.text', body: 'hi' },
    ...extra,
  }
}

function makeClient() {
  const emitter = new EventEmitter() as any
  const filters = new Map<string, string>()
  const client: any = emitter
  client.store = {
    token: undefined as string | undefined,
    setSyncToken(value: string) {
      this.token = value
    },
    getSyncToken() {
      return this.token
    },
    setFilterIdByName(name: string, id: string) {
      filters.set(name, id)
    },
    getFilterIdByName(name: string) {
      return filters.get(name)
    },
  }
  client.getUserId = () => '@bot:hs'
  client.startClient = async () => {}
  client.stopClient = () => {}
  client.http = { authedRequest: async () => ({ rooms: { invite: {} } }) }
  return { client, filters }
}

async function makeStorage() {
  const dir = await mkdtemp(path.join(tmpdir(), 'adapter-matrix-sync-'))
  return new Storage(dir, logger)
}

describe('SyncService 事件桥接', () => {
  test('首次同步屏蔽历史事件、去重并持久化 sync token', async () => {
    const storage = await makeStorage()
    const { client, filters } = makeClient()
    const sync = new SyncService({ client, storage, logger })
    const timeline: string[] = []
    const states: { eventId: string; live: boolean }[] = []
    const syncEvents: string[] = []
    const handlers: SyncEventHandlers = {
      onTimeline: (_roomId, event) => {
        timeline.push(event.event_id)
      },
      onState: (_roomId, event, live) => {
        states.push({ eventId: event.event_id, live })
      },
      onSync: (state) => syncEvents.push(state),
    }

    await sync.start(handlers, [])
    const ignoreBefore = sync.getIgnoreBefore()
    assert.ok(ignoreBefore > 0)

    const room = { roomId: '!r:hs' }
    // 历史事件被忽略
    client.emit(RoomEvent.Timeline, sdkEvent(rawTimeline('$old', 1)), room, false, false, { liveEvent: true })
    // 实时事件一次，重复 id 不再派发
    const liveTs = ignoreBefore + 1
    client.emit(RoomEvent.Timeline, sdkEvent(rawTimeline('$live', liveTs)), room, false, false, { liveEvent: true })
    client.emit(RoomEvent.Timeline, sdkEvent(rawTimeline('$live', liveTs)), room, false, false, { liveEvent: true })
    // 非 live / 状态事件不走 timeline 路径
    client.emit(RoomEvent.Timeline, sdkEvent(rawTimeline('$nolive', liveTs)), room, false, false, { liveEvent: false })
    client.emit(
      RoomEvent.Timeline,
      sdkEvent(
        rawTimeline('$state-in-timeline', liveTs, { type: 'm.room.name', state_key: '', content: { name: 'x' } }),
      ),
      room,
      false,
      false,
      { liveEvent: true },
    )

    const oldState = {
      event_id: '$old-state',
      type: 'm.room.name',
      room_id: '!r:hs',
      sender: '@a:hs',
      origin_server_ts: 1,
      state_key: '',
      content: { name: 'old' },
    }
    const liveState = {
      event_id: '$new-state',
      type: 'm.room.name',
      room_id: '!r:hs',
      sender: '@a:hs',
      origin_server_ts: liveTs,
      state_key: '',
      content: { name: 'new' },
    }
    client.emit(RoomStateEvent.Events, sdkEvent(oldState), { roomId: '!r:hs' })
    client.emit(RoomStateEvent.Events, sdkEvent(liveState), { roomId: '!r:hs' })

    client.store.setFilterIdByName('FILTER_SYNC_@bot:hs', 'FILTER_42')
    client.emit(ClientEvent.Sync, SyncState.Prepared, undefined, { nextSyncToken: 'sync-token-1' })

    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(timeline, ['$live'])
    assert.deepEqual(states, [
      { eventId: '$old-state', live: false },
      { eventId: '$new-state', live: true },
    ])
    assert.ok(syncEvents.includes(SyncState.Prepared))
    assert.equal(filters.get('FILTER_SYNC_@bot:hs'), 'FILTER_42')
    const persisted = await storage.load()
    assert.equal(persisted.syncToken, 'sync-token-1')
    assert.equal(persisted.filterId, 'FILTER_42')
    sync.stop()
  })

  test('已有 sync token 时恢复 token/filter 且不屏蔽离线事件', async () => {
    const storage = await makeStorage()
    await storage.saveSyncState({ syncToken: 'old-token', filterId: 'FILTER_OLD' })
    const { client, filters } = makeClient()
    const sync = new SyncService({ client, storage, logger })
    const timeline: string[] = []
    await sync.start({ onTimeline: (_roomId, event) => timeline.push(event.event_id) }, [])
    assert.equal(client.store.getSyncToken(), 'old-token')
    assert.equal(filters.get('FILTER_SYNC_@bot:hs'), 'FILTER_OLD')
    assert.equal(sync.getIgnoreBefore(), 0)
    client.emit(RoomEvent.Timeline, sdkEvent(rawTimeline('$offline', 5)), { roomId: '!r:hs' }, false, false, {
      liveEvent: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(timeline, ['$offline'])
    sync.stop()
  })

  test('同一房间的回调串行执行', async () => {
    const storage = await makeStorage()
    const { client } = makeClient()
    const sync = new SyncService({ client, storage, logger })
    await sync.start({}, [])
    const order: string[] = []
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const handlers: SyncEventHandlers = {
      onTimeline: async (_roomId, event) => {
        order.push(`start:${event.event_id}`)
        if (event.event_id === '$1') await gate
        order.push(`end:${event.event_id}`)
      },
    }
    sync.stop()
    const sync2 = new SyncService({ client, storage, logger })
    await sync2.start(handlers, [])
    const ts = Date.now() + 10
    client.emit(RoomEvent.Timeline, sdkEvent(rawTimeline('$1', ts)), { roomId: '!r:hs' }, false, false, {
      liveEvent: true,
    })
    client.emit(RoomEvent.Timeline, sdkEvent(rawTimeline('$2', ts)), { roomId: '!r:hs' }, false, false, {
      liveEvent: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(order, ['start:$1'])
    releaseFirst()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(order, ['start:$1', 'end:$1', 'start:$2', 'end:$2'])
    sync2.stop()
  })

  test('MyMembership：启动时已加入房间首个 join 标记 initial，离开/被封禁和重新加入正常派发', async () => {
    const storage = await makeStorage()
    const { client } = makeClient()
    const sync = new SyncService({ client, storage, logger })
    const events: any[] = []
    await sync.start({ onMyMembership: (payload) => events.push(payload) }, ['!r:hs'])

    const memberEvent = rawTimeline('$m', Date.now(), {
      type: 'm.room.member',
      state_key: '@bot:hs',
      sender: '@alice:hs',
      content: { membership: 'join' },
    })
    const room: any = {
      roomId: '!r:hs',
      currentState: {
        getStateEvents: () => sdkEvent(memberEvent),
      },
    }
    client.emit(RoomEvent.MyMembership, room, 'join', undefined)
    client.emit(RoomEvent.MyMembership, room, 'leave', 'join')
    client.emit(RoomEvent.MyMembership, room, 'join', 'leave')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(events.length, 3)
    assert.equal(events[0].initial, true)
    assert.equal(events[1].membership, 'leave')
    assert.equal(events[1].initial, false)
    assert.equal(events[2].membership, 'join')
    assert.equal(events[2].initial, false)
    assert.equal(events[2].event.room_id, '!r:hs')
    sync.stop()
  })

  test('邀请事件、账号数据、TimelineReset 转发', async () => {
    const storage = await makeStorage()
    const { client } = makeClient()
    const sync = new SyncService({ client, storage, logger })
    const invites: string[] = []
    const accountData: string[] = []
    const resets: string[] = []
    await sync.start(
      {
        onInvite: (roomId) => {
          invites.push(roomId)
        },
        onAccountData: (type) => accountData.push(type),
        onTimelineReset: (roomId) => resets.push(roomId),
      },
      [],
    )

    const inviteMember = rawTimeline('', Date.now(), {
      type: 'm.room.member',
      state_key: '@bot:hs',
      sender: '@alice:hs',
      content: { membership: 'invite', is_direct: true },
    })
    const inviteRoom: any = {
      roomId: '!inv:hs',
      getMyMembership: () => 'invite',
      currentState: { getStateEvents: () => sdkEvent(inviteMember) },
    }
    client.emit(ClientEvent.Room, inviteRoom)
    client.emit(ClientEvent.AccountData, {
      getType: () => 'm.direct',
      getContent: () => ({ '@alice:hs': ['!dm:hs'] }),
    })
    client.emit(RoomEvent.TimelineReset, { roomId: '!r:hs' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(invites, ['!inv:hs'])
    assert.deepEqual(accountData, ['m.direct'])
    assert.deepEqual(resets, ['!r:hs'])
    sync.stop()
  })

  test('waitForSync：Prepared 成功，Error 失败，已就绪立即返回', async () => {
    const storage = await makeStorage()
    const { client } = makeClient()
    const sync = new SyncService({ client, storage, logger })
    await sync.start({}, [])
    const wait = sync.waitForSync(1000)
    client.emit(ClientEvent.Sync, SyncState.Prepared, undefined, {})
    await wait
    await sync.waitForSync(1)
    sync.stop()

    const failing = makeClient()
    const sync2 = new SyncService({ client: failing.client, storage, logger })
    await sync2.start({}, [])
    const wait2 = sync2.waitForSync(1000)
    failing.client.emit(ClientEvent.Sync, SyncState.Error, undefined, { error: new Error('boom') })
    await assert.rejects(wait2, /ERROR state/)
    await assert.rejects(sync2.waitForSync(10), /ERROR state/)
    sync2.stop()
  })

  test('时间限超时失败', async () => {
    const storage = await makeStorage()
    const { client } = makeClient()
    const sync = new SyncService({ client, storage, logger })
    await sync.start({}, [])
    await assert.rejects(sync.waitForSync(5), /timed out/)
    sync.stop()
  })
})
