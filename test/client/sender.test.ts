import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import type { OutboundEvent } from '../../src/client/events.ts'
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

const text = (body: string, extra: Record<string, unknown> = {}): OutboundEvent => ({
  content: { msgtype: 'm.text', body, ...extra },
})

const media = (
  msgtype: 'm.image' | 'm.video' | 'm.audio' | 'm.file',
  data = new Uint8Array([1]),
  filename = 'a.png',
): OutboundEvent => ({
  content: { msgtype },
  media: [{ msgtype, data, filename, type: 'image/png' }],
})

describe('Sender 发送事件', () => {
  test('文本事件原样发送，txn id 固定', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const events = [text('hello @alice', { 'm.relates_to': { 'm.in_reply_to': { event_id: '$target' } } })]
    const result = await sender.sendEvents('!r:hs', events)
    assert.deepEqual(result, { ids: ['$event1'], errors: [] })
    assert.equal(fake.events.length, 1)
    const event = fake.events[0]!
    assert.equal(event.roomId, '!r:hs')
    assert.equal(event.eventType, 'm.room.message')
    assert.equal(event.txnId, 'txn-1')
    assert.deepEqual(event.content, events[0]!.content)
  })

  test('先上传全部媒体再发送，媒体 content 补 url/info/body', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport, {
      loadResource: async (src: string) => ({
        data: new TextEncoder().encode(src),
        type: 'image/png',
        filename: 'remote.png',
      }),
    })
    const events = [
      text('see'),
      { content: { msgtype: 'm.image' }, media: [{ msgtype: 'm.image' as const, src: 'https://x/a.png' }] },
      {
        content: { msgtype: 'm.file' as const },
        media: [
          {
            msgtype: 'm.file' as const,
            data: new Uint8Array([3]),
            filename: 'b.bin',
            type: 'application/octet-stream',
          },
        ],
      },
    ]
    const result = await sender.sendEvents('!r:hs', events)
    assert.deepEqual(result.ids, ['$event1', '$event2', '$event3'])
    assert.equal(fake.uploads.length, 2)
    assert.equal(fake.uploads[0]!.filename, 'remote.png')
    assert.equal(fake.uploads[0]!.type, 'image/png')
    assert.equal(fake.events.length, 3)
    assert.deepEqual(
      fake.events.map((event) => event.txnId),
      ['txn-1', 'txn-2', 'txn-3'],
    )
    assert.deepEqual(fake.events[1]!.content, {
      msgtype: 'm.image',
      body: 'remote.png',
      url: 'mxc://hs/upload1',
      filename: 'remote.png',
      info: { mimetype: 'image/png', size: 'https://x/a.png'.length },
    })
    assert.deepEqual(fake.events[2]!.content, {
      msgtype: 'm.file',
      body: 'b.bin',
      url: 'mxc://hs/upload2',
      filename: 'b.bin',
      info: { mimetype: 'application/octet-stream', size: 1 },
    })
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
    const result = await sender.sendEvents('!r:hs', [text('hello'), media('m.image'), media('m.file')])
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
    const result = await sender.sendEvents('!r:hs', [text('text'), media('m.image')])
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
    const a1 = sender.sendEvents('!a:hs', [text('1')])
    const a2 = sender.sendEvents('!a:hs', [text('2')])
    const b1 = sender.sendEvents('!b:hs', [text('x')])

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

  test('MSC4274 画廊：多条媒体事件聚合成单个 itemtypes 事件', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const gallery: OutboundEvent = {
      content: {
        msgtype: 'dm.filament.gallery',
        body: 'look',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$orig' } },
        itemtypes: [
          { itemtype: 'm.image', body: 'a.png' },
          { itemtype: 'm.image' },
          { itemtype: 'm.file', info: { mimetype: 'application/pdf' } },
        ],
      },
      media: [
        { msgtype: 'm.image', data: new Uint8Array([1]), filename: 'a.png', type: 'image/png' },
        { msgtype: 'm.image', data: new Uint8Array([2]), filename: 'b.jpg', type: 'image/jpeg' },
        { msgtype: 'm.file', data: new Uint8Array([3]), filename: 'c.pdf', type: 'application/pdf' },
      ],
    }
    const result = await sender.sendEvents('!r:hs', [gallery])
    assert.deepEqual(result.ids, ['$event1'])
    assert.equal(fake.events.length, 1)
    assert.equal(fake.uploads.length, 3)
    const content = fake.events[0]!.content
    assert.equal(content.msgtype, 'dm.filament.gallery')
    assert.equal(content.body, 'look')
    assert.deepEqual(content['m.relates_to'], { 'm.in_reply_to': { event_id: '$orig' } })
    assert.deepEqual(content.itemtypes, [
      {
        itemtype: 'm.image',
        body: 'a.png',
        url: 'mxc://hs/upload1',
        filename: 'a.png',
        info: { mimetype: 'image/png', size: 1 },
      },
      {
        itemtype: 'm.image',
        body: 'b.jpg',
        url: 'mxc://hs/upload2',
        filename: 'b.jpg',
        info: { mimetype: 'image/jpeg', size: 1 },
      },
      {
        itemtype: 'm.file',
        body: 'c.pdf',
        url: 'mxc://hs/upload3',
        filename: 'c.pdf',
        info: { mimetype: 'application/pdf', size: 1 },
      },
    ])
  })

  test('单张媒体带文本 caption 时保留 body/formatted_body 与 filename', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const result = await sender.sendEvents('!r:hs', [
      {
        content: {
          msgtype: 'm.image',
          body: '**caption**',
          format: 'org.matrix.custom.html',
          formatted_body: '<b>caption</b>',
        },
        media: [{ msgtype: 'm.image', data: new Uint8Array([1]), filename: 'a.png', type: 'image/png' }],
      },
    ])
    assert.deepEqual(result.ids, ['$event1'])
    assert.deepEqual(fake.events[0]!.content, {
      msgtype: 'm.image',
      body: '**caption**',
      format: 'org.matrix.custom.html',
      formatted_body: '<b>caption</b>',
      url: 'mxc://hs/upload1',
      filename: 'a.png',
      info: { mimetype: 'image/png', size: 1 },
    })
  })

  test('MSC2545：m.sticker 事件上传媒体后发送 m.sticker content', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const result = await sender.sendEvents('!r:hs', [
      {
        eventType: 'm.sticker',
        content: { body: 'a cat', info: { w: 512, h: 512 } },
        media: [{ msgtype: 'm.image', data: new Uint8Array([1]), filename: 'cat.png', type: 'image/png' }],
      },
    ])
    assert.deepEqual(result.ids, ['$event1'])
    assert.equal(fake.events[0]!.eventType, 'm.sticker')
    assert.equal(fake.events[0]!.content.body, 'a cat')
    assert.equal(fake.events[0]!.content.url, 'mxc://hs/upload1')
    assert.equal(fake.events[0]!.content.msgtype, undefined)
    assert.deepEqual(fake.events[0]!.content.info, { w: 512, h: 512, mimetype: 'image/png', size: 1 })
  })

  test('MSC4144：媒体带 fallback profile 时 body 加前缀并保留 filename', async () => {
    const fake = makeTransport()
    const sender = makeSender(fake.transport)
    const result = await sender.sendEvents('!r:hs', [
      {
        content: {
          msgtype: 'm.image',
          'com.beeper.per_message_profile': {
            id: 'meow',
            displayname: 'cat',
            has_fallback: true,
          },
        },
        media: [{ msgtype: 'm.image', data: new Uint8Array([1]), filename: 'a.png', type: 'image/png' }],
      },
    ])
    assert.deepEqual(result.ids, ['$event1'])
    assert.equal(fake.events[0]!.content.body, 'cat: a.png')
    assert.equal(fake.events[0]!.content.filename, 'a.png')
    assert.deepEqual(fake.events[0]!.content['com.beeper.per_message_profile'], {
      id: 'meow',
      displayname: 'cat',
      has_fallback: true,
    })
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

    assert.equal(await sender.redact('!r:hs', '$msg', 'spam'), '$redact2')
    assert.deepEqual(fake.redactions[1], { roomId: '!r:hs', eventId: '$msg', reason: 'spam' })
  })
})
