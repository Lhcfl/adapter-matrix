import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import { decodeMessage, decodeSession, guessQuotedUserId } from '../src/decoder.ts'

const quoted = { id: '$m1', content: '被回复的消息', user: { id: '@bob:example.org' } }

/** decodeMessage 只需要 getMessage + connection.mediaUrl */
const fakeBot = {
  ctx: { bots: [] },
  connection: { mediaUrl: (mxc?: string) => mxc },
  getMessage: async () => quoted,
  // 测试里默认没有成员状态（对应「拉不到 /state」的退路）
  resolveMember: async () => undefined,
  invalidateMembers: () => {},
  logger: { warn() {}, debug() {}, info() {}, error() {} },
} as any

/** 模拟 Synapse 对被引用事件返回 404 */
const failingBot = {
  ...fakeBot,
  getMessage: async () => { throw Object.assign(new Error('not found'), { errcode: 'M_NOT_FOUND' }) },
} as any

function replyEvent(content: Record<string, unknown> = {}) {
  return {
    type: 'm.room.message',
    event_id: '$m2',
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    origin_server_ts: 1700000000000,
    content: {
      msgtype: 'm.text',
      body: '/act 拍了拍',
      'm.relates_to': { 'm.in_reply_to': { event_id: '$m1' } },
      ...content,
    },
  } as any
}

describe('decodeMessage 的引用处理', () => {
  test('引用消息进 message.quote，不污染 content（否则命令匹配会失败）', async () => {
    const message = await decodeMessage(fakeBot, replyEvent())
    assert.equal(message!.content, '/act 拍了拍')
    assert.ok(!message!.content.includes('quote'))
    assert.equal(message!.quote!.id, '$m1')
    assert.equal(message!.quote!.user!.id, '@bob:example.org')
  })

  test('message.id 来自 event_id（raw 结构），不是 eventId', async () => {
    const message = await decodeMessage(fakeBot, replyEvent())
    assert.equal(message!.id, '$m2')
    assert.equal(message!.timestamp, 1700000000000)
    assert.equal(message!.user!.id, '@alice:example.org')
  })

  test('非引用消息没有 quote', async () => {
    const event = replyEvent()
    delete event.content['m.relates_to']
    const message = await decodeMessage(fakeBot, event)
    assert.equal(message!.quote, undefined)
  })

  test('编辑消息用 m.new_content 的正文', async () => {
    const message = await decodeMessage(fakeBot, replyEvent({
      body: '* /act 拍了拍',
      'm.new_content': { msgtype: 'm.text', body: '/act 拍了拍 v2' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$m1' },
    }))
    assert.equal(message!.content, '/act 拍了拍 v2')
  })

  test('媒体消息转成对应元素', async () => {
    const message = await decodeMessage(fakeBot, replyEvent({
      msgtype: 'm.image',
      body: 'a.png',
      url: 'mxc://example.org/abc',
      filename: 'a.png',
      'm.relates_to': undefined,
    }))
    assert.ok(message!.content.includes('<img'))
    assert.ok(message!.content.includes('mxc://example.org/abc'))
  })

  test('不支持的 msgtype 返回 undefined', async () => {
    const message = await decodeMessage(fakeBot, replyEvent({ msgtype: 'm.sticker' }))
    assert.equal(message, undefined)
  })
})

describe('被引用事件取不到时的降级', () => {
  test('fetch 失败仍保留 quote.id', async () => {
    const message = await decodeMessage(failingBot, replyEvent())
    assert.equal(message!.quote!.id, '$m1')
  })

  test('m.mentions 只有一个人时把它当作被回复者', async () => {
    const message = await decodeMessage(failingBot, replyEvent({
      'm.mentions': { user_ids: ['@bob:example.org'] },
    }))
    assert.equal(message!.quote!.user!.id, '@bob:example.org')
  })

  test('富回复 fallback 的 @ 优先', async () => {
    const message = await decodeMessage(failingBot, replyEvent({
      body: '> <@carol:example.org> 原文\n\n/act 拍了拍',
      'm.mentions': { user_ids: ['@bob:example.org'] },
    }))
    assert.equal(message!.quote!.user!.id, '@carol:example.org')
  })

  test('推断不出来时 user 留空（调用方自己兜底）', async () => {
    const message = await decodeMessage(failingBot, replyEvent())
    assert.equal(message!.quote!.user, undefined)
  })

  test('guessQuotedUserId 直接调用', () => {
    assert.equal(guessQuotedUserId({ msgtype: 'm.text', body: '> <@a:b> x' } as any), '@a:b')
    assert.equal(guessQuotedUserId({ msgtype: 'm.text', body: 'hi' } as any), undefined)
  })
})

describe('sync 形状的事件（没有 room_id）', () => {
  /** 记录 getMessage 收到的 roomId */
  const calls: { roomId?: string; eventId?: string }[] = []
  const syncBot = {
    userId: '@linquebot:example.org',
    ctx: { bots: [] },
    connection: { mediaUrl: (mxc?: string) => mxc, isDirect: () => false, stateEvent: async () => undefined },
    logger: { warn() {}, debug() {}, info() {}, error() {} },
    getMessage: async (roomId: string, eventId: string) => {
      calls.push({ roomId, eventId })
      return { id: eventId, content: '被回复的消息', user: { id: '@bob:example.org' } }
    },
    resolveMember: async () => undefined,
    invalidateMembers: () => {},
    session: () => {
      const session: any = { event: {}, setInternal() { return session } }
      return session
    },
  } as any

  test('decodeSession 用入参 roomId 补齐，quote 才能取到', async () => {
    calls.length = 0
    const { decodeSession } = await import('../src/decoder.ts')
    const syncEvent = replyEvent()
    delete (syncEvent as any).room_id   // sync 的 timeline 事件长这样

    const session: any = await decodeSession(syncBot, '!room:example.org', syncEvent)
    assert.equal(session.event.message.elements.join(''), '/act 拍了拍')
    assert.deepEqual(calls[0], { roomId: '!room:example.org', eventId: '$m1' })
    assert.equal(session.event.message.quote.id, '$m1')
    assert.equal(session.event.message.quote.user.id, '@bob:example.org')
  })
})

describe('调试落盘', () => {
  test('MessageRecorder 追加 JSONL', async () => {
    const { MessageRecorder } = await import('../src/debug.ts')
    const { mkdtemp, readFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')

    const dir = await mkdtemp(path.join(tmpdir(), 'rec-'))
    const recorder = new MessageRecorder(path.join(dir, 'm.jsonl'))
    recorder.record({ ts: 1, dir: 'in', roomId: '!r', eventId: '$1', raw: { a: 1 } })
    recorder.record({ ts: 2, dir: 'in', roomId: '!r', eventId: '$2', raw: { b: 2 } })
    await new Promise((r) => setTimeout(r, 100))

    const lines = (await readFile(path.join(dir, 'm.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[0]!).eventId, '$1')
    assert.deepEqual(JSON.parse(lines[1]!).raw, { b: 2 })
  })
})

describe('decodeSession 的发送者信息', () => {
  function memberBot(displayname: string | undefined) {
    return {
      userId: '@linquebot:example.org',
      ctx: { bots: [] },
      connection: { mediaUrl: (mxc?: string) => mxc, isDirect: () => false, stateEvent: async () => undefined },
      logger: { warn() {}, debug() {}, info() {}, error() {} },
      getMessage: async () => undefined,
      resolveMember: async () => (displayname ? { displayname, membership: 'join' } : undefined),
      invalidateMembers: () => {},
      session: () => {
        const session: any = { event: {}, setInternal() { return session } }
        return session
      },
    } as any
  }

  function event() {
    return {
      type: 'm.room.message',
      event_id: '$m1',
      room_id: '!room:example.org',
      sender: '@alice:example.org',
      origin_server_ts: 1700000000000,
      content: { msgtype: 'm.text', body: 'hi' },
    } as any
  }

  test('从房间成员状态取 displayname，挂到 event.user / event.member', async () => {
    const session: any = await decodeSession(memberBot('Nil Carulia'), '!room:example.org', event())
    assert.equal(session.event.user.name, 'Nil Carulia')
    assert.equal(session.event.member.name, 'Nil Carulia')
    assert.equal(session.event.user.id, '@alice:example.org')
    // koishi 的 session.author / session.username 就是把 event.user / event.member 拼起来，
    // 这里只能验字段（测试用的是普通对象，没有 Session 原型上的 getter）
  })

  test('拿不到成员状态时退回只有 id 的 user', async () => {
    const session: any = await decodeSession(memberBot(undefined), '!room:example.org', event())
    assert.equal(session.event.user.id, '@alice:example.org')
    assert.equal(session.event.user.name, '@alice:example.org')
    assert.equal(session.event.member, undefined)
  })
})
