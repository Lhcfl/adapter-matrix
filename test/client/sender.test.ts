import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import type { OutboundPlan } from '../../src/client/events.ts'
import { Sender, type SenderTransport } from '../../src/client/sender.ts'

const SELF = '@bot:hs'
const logger = { debug() {}, info() {}, warn() {}, error() {} }

function makeTransport(overrides: Partial<SenderTransport> = {}) {
  const uploads: { data: Uint8Array; type: string; filename?: string }[] = []
  const events: { roomId: string; eventType: string; content: Record<string, unknown>; txnId?: string }[] = []
  const redactions: { roomId: string; eventId: string; reason?: string }[] = []
  let relations: any[] = []
  let eventCounter = 0
  const transport: SenderTransport = {
    async upload(data, type, filename) {
      uploads.push({ data, type, filename })
      return `mxc://hs/upload${uploads.length}`
    },
    async sendEvent(roomId, eventType, content, txnId) {
      events.push({ roomId, eventType, content, txnId })
      eventCounter++
      return `$event${eventCounter}`
    },
    async redact(roomId, eventId, reason) {
      redactions.push({ roomId, eventId, reason })
      return `$redact${redactions.length}`
    },
    async fetchRelations() {
      return relations
    },
    ...overrides,
  }
  return {
    transport,
    uploads,
    events,
    redactions,
    setRelations(events: any[]) {
      relations = events
    },
  }
}

function makeSender(transport: SenderTransport, options: { loadResource?: any } = {}) {
  let counter = 0
  return new Sender(transport, {
    selfUserId: SELF,
    logger,
    generateTxnId: () => `txn-${++counter}`,
    ...options,
  })
}

describe('Sender 发送计划', () => {
  test('文本消息：body / formatted_body / mentions / reply 关系和固定 txn id', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const plan: OutboundPlan = {
      text: {
        body: 'hello @alice',
        html: 'hello <a href="https://matrix.to/#/@alice:hs">@alice</a>',
        mentions: ['@alice:hs'],
        mentionRoom: true,
      },
      media: [],
      replyTo: '$target',
    }
    const result = await sender.sendPlan('!r:hs', plan)
    assert.deepEqual(result, { ids: ['$event1'], errors: [] })
    assert.equal(fake.events.length, 1)
    const event = fake.events[0]!
    assert.equal(event.roomId, '!r:hs')
    assert.equal(event.eventType, 'm.room.message')
    assert.equal(event.txnId, 'txn-1')
    assert.equal(event.content.msgtype, 'm.text')
    assert.equal(event.content.body, 'hello @alice')
    assert.equal(event.content.format, 'org.matrix.custom.html')
    assert.equal(event.content.formatted_body, plan.text!.html)
    assert.deepEqual(event.content['m.mentions'], { user_ids: ['@alice:hs'], room: true })
    assert.deepEqual(event.content['m.relates_to'], { 'm.in_reply_to': { event_id: '$target' } })
  })

  test('编辑消息：m.replace + m.new_content + body 星号前缀', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const plan: OutboundPlan = {
      text: { body: 'new text', html: '<b>new text</b>', mentions: [], mentionRoom: false },
      media: [],
      editOf: '$original',
    }
    await sender.sendPlan('!r:hs', plan)
    const content = fake.events[0]!.content
    assert.equal(content.body, '* new text')
    assert.equal(content.msgtype, 'm.text')
    assert.deepEqual(content['m.relates_to'], { rel_type: 'm.replace', event_id: '$original' })
    assert.deepEqual(content['m.new_content'], {
      msgtype: 'm.text',
      body: 'new text',
      format: 'org.matrix.custom.html',
      formatted_body: '<b>new text</b>',
    })
  })

  test('非法编辑（含媒体 / 空文本）不发送任何事件', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const withMedia = await sender.sendPlan('!r:hs', {
      text: { body: 'edit', mentions: [], mentionRoom: false },
      media: [{ src: 'https://x/a.png', msgtype: 'm.image' }],
      editOf: '$x',
    })
    assert.equal(withMedia.ids.length, 0)
    assert.match(withMedia.errors[0]!.message, /can't edit a message into a media message/)
    const emptyEdit = await sender.sendPlan('!r:hs', { media: [], editOf: '$x' })
    assert.equal(emptyEdit.ids.length, 0)
    assert.match(emptyEdit.errors[0]!.message, /requires text content/)
    assert.equal(fake.events.length, 0)
    assert.equal(fake.uploads.length, 0)
  })

  test('图文混排：先上传全部媒体，文本消息挂 reply，媒体消息不重复挂', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport, {
      loadResource: async (src: string) => ({
        data: new TextEncoder().encode(src),
        type: 'image/png',
        filename: 'a.png',
      }),
    })
    const result = await sender.sendPlan('!r:hs', {
      text: { body: 'see', mentions: [], mentionRoom: false },
      media: [
        { src: 'https://x/a.png', msgtype: 'm.image' },
        { data: new Uint8Array([1, 2, 3]), msgtype: 'm.file', filename: 'b.bin', type: 'application/octet-stream' },
      ],
      replyTo: '$origin',
    })
    assert.deepEqual(result.ids, ['$event1', '$event2', '$event3'])
    assert.equal(fake.uploads.length, 2)
    assert.equal(fake.uploads[0]!.filename, 'a.png')
    assert.equal(fake.uploads[0]!.type, 'image/png')
    assert.equal(fake.events.length, 3)
    assert.deepEqual(
      fake.events.map((event) => event.txnId),
      ['txn-1', 'txn-2', 'txn-3'],
    )
    // 文本挂引用
    assert.deepEqual(fake.events[0]!.content['m.relates_to'], { 'm.in_reply_to': { event_id: '$origin' } })
    // 媒体不挂引用
    assert.equal(fake.events[1]!.content['m.relates_to'], undefined)
    assert.equal(fake.events[1]!.content.msgtype, 'm.image')
    assert.equal(fake.events[1]!.content.body, 'a.png')
    assert.equal(fake.events[1]!.content.url, 'mxc://hs/upload1')
    assert.deepEqual(fake.events[1]!.content.info, { mimetype: 'image/png', size: 'https://x/a.png'.length })
    assert.equal(fake.events[2]!.content.msgtype, 'm.file')
    assert.equal(fake.events[2]!.content.filename, 'b.bin')
    assert.deepEqual(fake.events[2]!.content.info, { mimetype: 'application/octet-stream', size: 3 })
  })

  test('纯媒体消息：reply 关系挂在第一条媒体上', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    await sender.sendPlan('!r:hs', {
      media: [
        { data: new Uint8Array([1]), msgtype: 'm.image', filename: 'a.png', type: 'image/png' },
        { data: new Uint8Array([2]), msgtype: 'm.file', filename: 'b.bin', type: 'application/octet-stream' },
      ],
      replyTo: '$origin',
    })
    assert.equal(fake.events.length, 2)
    assert.deepEqual(fake.events[0]!.content['m.relates_to'], { 'm.in_reply_to': { event_id: '$origin' } })
    assert.equal(fake.events[1]!.content['m.relates_to'], undefined)
  })

  test('上传阶段失败时不发送任何消息，错误进入结果', async () => {
    let uploaded = 0
    const fake = makeTransport({
      async upload(data, type, filename) {
        uploaded++
        if (uploaded === 2) throw new Error('upload failed')
        fake.uploads.push({ data, type, filename })
        return `mxc://hs/${uploaded}`
      },
    })
    const sender = makeSender(fake.transport)
    const result = await sender.sendPlan('!r:hs', {
      text: { body: 'hello', mentions: [], mentionRoom: false },
      media: [
        { data: new Uint8Array([1]), msgtype: 'm.image', filename: 'a.png' },
        { data: new Uint8Array([2]), msgtype: 'm.file', filename: 'b.bin' },
      ],
    })
    assert.equal(result.ids.length, 0)
    assert.equal(result.errors.length, 1)
    assert.equal(fake.events.length, 0)
    assert.equal(fake.uploads.length, 1)
  })

  test('部分发送失败保留已成功 id 并返回错误', async () => {
    let sent = 0
    const fake = makeTransport({
      async sendEvent(roomId, eventType, content, txnId) {
        sent++
        fake.events.push({ roomId, eventType, content, txnId })
        if (sent === 2) throw new Error('send failed')
        return `$ok${sent}`
      },
    })
    const sender = makeSender(fake.transport)
    const result = await sender.sendPlan('!r:hs', {
      text: { body: 'text', mentions: [], mentionRoom: false },
      media: [
        { data: new Uint8Array([1]), msgtype: 'm.image', filename: 'a.png' },
        { data: new Uint8Array([2]), msgtype: 'm.file', filename: 'b.bin' },
      ],
    })
    assert.deepEqual(result.ids, ['$ok1'])
    assert.equal(result.errors.length, 1)
    assert.equal(fake.events.length, 2)
  })

  test('同房间 FIFO 串行；不同房间可并行', async () => {
    let releaseSecond!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const order: string[] = []
    const fake = makeTransport({
      async sendEvent(roomId, _eventType, content) {
        const tag = `${roomId}:${String(content.body)}`
        order.push(`start:${tag}`)
        if (roomId === '!a:hs' && content.body === '2') await gate
        order.push(`end:${tag}`)
        return `${tag}`
      },
    })
    const sender = makeSender(fake.transport)
    const plan = (body: string): OutboundPlan => ({
      text: { body, mentions: [], mentionRoom: false },
      media: [],
    })

    const a1 = sender.sendPlan('!a:hs', plan('1'))
    const a2 = sender.sendPlan('!a:hs', plan('2'))
    const b1 = sender.sendPlan('!b:hs', plan('x'))

    await new Promise((resolve) => setTimeout(resolve, 10))
    // a2 被阻塞时，b 房间可以并行完成；同房间的 a1 必须先于 a2
    assert.ok(order.indexOf('end:!a:hs:1') < order.indexOf('start:!a:hs:2'))
    assert.ok(order.includes('start:!a:hs:2'))
    assert.ok(!order.includes('end:!a:hs:2'))
    assert.ok(order.includes('end:!b:hs:x'))
    releaseSecond()
    await Promise.all([a1, a2, b1])
    assert.ok(order.indexOf('end:!a:hs:2') > order.indexOf('start:!a:hs:2'))
    assert.equal(order[order.length - 1], 'end:!a:hs:2')
  })

  test('reaction / 取消 reaction / redact', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    await sender.react('!r:hs', '$msg', '👍')
    assert.equal(fake.events[0]!.eventType, 'm.reaction')
    assert.deepEqual(fake.events[0]!.content, {
      'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg', key: '👍' },
    })
    assert.equal(fake.events[0]!.txnId, 'txn-1')

    fake.setRelations([
      {
        type: 'm.reaction',
        event_id: '$other',
        room_id: '!r:hs',
        sender: '@someone:hs',
        origin_server_ts: 1,
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg', key: '👍' } },
      },
      {
        type: 'm.reaction',
        event_id: '$mine',
        room_id: '!r:hs',
        sender: SELF,
        origin_server_ts: 2,
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg', key: '👍' } },
      },
    ])
    assert.equal(await sender.unreact('!r:hs', '$msg', '👍'), '$redact1')
    assert.deepEqual(fake.redactions[0], { roomId: '!r:hs', eventId: '$mine', reason: undefined })

    fake.setRelations([])
    assert.equal(await sender.unreact('!r:hs', '$msg', '❤️'), undefined)
    assert.equal(fake.redactions.length, 1)

    assert.equal(await sender.redact('!r:hs', '$msg', 'spam'), '$redact2')
    assert.deepEqual(fake.redactions[1], { roomId: '!r:hs', eventId: '$msg', reason: 'spam' })
  })
})
