import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import type { MemberSnapshot, RoomSnapshot } from '../../src/client/events.ts'
import { buildChannel, buildDmGuild, buildGuild, buildMember, buildUser } from '../../src/translation/entities.ts'

const ctx = {
  resolveMediaUrl: (mxc?: string) => (mxc ? `proxy:${mxc}` : undefined),
  isBot: (userId: string) => userId === '@bot:hs',
}

function room(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    id: '!room:hs',
    name: 'Room',
    isSpace: false,
    isDirect: false,
    spaceChildren: [],
    powerLevels: {},
    encryptionEnabled: false,
    ...overrides,
  }
}

function member(overrides: Partial<MemberSnapshot> = {}): MemberSnapshot {
  return {
    userId: '@alice:hs',
    membership: 'join',
    displayname: 'Alice',
    avatarUrl: 'mxc://hs/a',
    ...overrides,
  }
}

describe('实体映射', () => {
  test('buildUser：displayname / avatar / isBot', () => {
    assert.deepEqual(buildUser('@alice:hs', { displayname: 'Alice', avatar_url: 'mxc://hs/a' }, ctx), {
      id: '@alice:hs',
      name: 'Alice',
      nick: 'Alice',
      avatar: 'proxy:mxc://hs/a',
      isBot: false,
    })
    assert.deepEqual(buildUser('@alice:hs', {}, ctx), {
      id: '@alice:hs',
      name: '@alice:hs',
      isBot: false,
    })
    assert.equal(buildUser('@bot:hs', {}, ctx).isBot, true)
  })

  test('buildGuild：取房间名/头像，缺省回退房间 id', () => {
    assert.deepEqual(buildGuild(room({ avatarUrl: 'mxc://hs/r' }), ctx), {
      id: '!room:hs',
      name: 'Room',
      avatar: 'proxy:mxc://hs/r',
    })
    assert.deepEqual(buildGuild(room({ name: undefined }), ctx), {
      id: '!room:hs',
      name: '!room:hs',
    })
  })

  test('buildChannel：普通文本频道 vs DIRECT 私聊频道', () => {
    assert.deepEqual(buildChannel(room(), ctx), {
      id: '!room:hs',
      name: 'Room',
      type: 0,
    })
    const direct = buildChannel(room({ isDirect: true, name: undefined }), ctx)
    assert.equal(direct.type, 1)
    assert.equal(direct.name, '!room:hs')
  })

  test('buildMember：user/name/nick/avatar 与权限等级 role id', () => {
    const plain = buildMember(member(), ctx)
    assert.equal(plain.user.name, 'Alice')
    assert.equal(plain.name, 'Alice')
    assert.equal(plain.nick, 'Alice')
    assert.equal(plain.avatar, 'proxy:mxc://hs/a')
    const withRole = buildMember(member(), { ...ctx, powerLevel: 50 })
    assert.deepEqual(withRole.roles, [{ id: '50' }])
    const minimal = buildMember(member({ displayname: undefined, avatarUrl: undefined }), ctx)
    assert.equal(minimal.name, '@alice:hs')
    assert.equal(minimal.nick, undefined)
    assert.equal(minimal.avatar, undefined)
  })

  test('DM 特殊群固定 id / 名字', () => {
    assert.deepEqual(buildDmGuild(), { id: 'dm', name: 'DM' })
  })
})
