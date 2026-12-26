import assert from 'node:assert/strict'
import { h } from '@satorijs/core'
import { describe, test } from 'vitest'

import { ElementsRenderer } from '../../src/translation/elements.ts'
import { planMessage } from '../../src/translation/outbound.ts'

function render(elements: any[]) {
  const renderer = new ElementsRenderer()
  renderer.render(elements)
  return renderer.result()
}

describe('ElementsRenderer（Satori 元素 → body + formatted_body）', () => {
  test('纯文本与 HTML 转义', () => {
    const result = render(['hello <world> & "friends"'])
    assert.equal(result.body, 'hello <world> & "friends"')
    assert.equal(result.html, 'hello &lt;world&gt; &amp; &quot;friends&quot;')
  })

  test('格式化标记：body 用 markdown 风格，html 用标签', () => {
    const result = render([
      h('b', ['bold']),
      ' ',
      h('i', ['italic']),
      ' ',
      h('code', ['code']),
      ' ',
      h('s', ['gone']),
      ' ',
      h('u', ['under']),
      ' ',
      h('sup', ['2']),
      ' ',
      h('sub', ['1']),
    ])
    assert.equal(result.body, '**bold** *italic* `code` ~~gone~~ __under__ ^2^ ~1~')
    assert.equal(
      result.html,
      '<b>bold</b> <i>italic</i> <code>code</code> <s>gone</s> <u>under</u> <sup>2</sup> <sub>1</sub>',
    )
  })

  test('链接两边各自渲染', () => {
    const result = render([h('a', { href: 'https://example.org' }, ['site'])])
    assert.equal(result.body, '[site](https://example.org)')
    assert.equal(result.html, '<a href="https://example.org">site</a>')
  })

  test('at / at all 产生 mentions 与 matrix.to 链接', () => {
    const result = render([
      h('at', { id: '@alice:example.org', name: 'alice' }),
      ' hi ',
      h('at', { id: '@alice:example.org', name: 'alice' }),
      h('at', { type: 'all' }),
    ])
    assert.deepEqual(result.mentions, ['@alice:example.org'])
    assert.equal(result.mentionRoom, true)
    assert.equal(result.body, '@alice hi @alice@room')
    assert.ok(result.html.includes('https://matrix.to/#/@alice:example.org'))
    assert.ok(result.html.includes('https://matrix.to/#/@room'))
  })

  test('sharp 房间链接', () => {
    const result = render([h('sharp', { id: '#room:example.org', name: 'room' })])
    assert.equal(result.body, '#room')
    assert.equal(result.html, '<a href="https://matrix.to/#/#room:example.org">#room</a>')
  })

  test('quote 只设置 replyTo，不拼进正文', () => {
    const result = render([h('quote', { id: '$abc' }), 'reply'])
    assert.equal(result.replyTo, '$abc')
    assert.equal(result.body, 'reply')
    assert.equal(result.html, 'reply')
  })

  test('媒体元素进入待上传队列，记录 src/data/type/filename/msgtype', () => {
    const data = new Uint8Array([1, 2, 3])
    const result = render([
      'see',
      h('img', { src: 'https://example.org/a.png', filename: 'a.png', type: 'image/png' }),
      h('video', { src: 'https://example.org/v.mp4' }),
      h('record', { src: 'https://example.org/a.ogg' }),
      h('file', { data, filename: 'b.pdf', type: 'application/pdf' }),
    ])
    assert.equal(result.body, 'see')
    assert.deepEqual(
      result.media.map((item) => item.msgtype),
      ['m.image', 'm.video', 'm.audio', 'm.file'],
    )
    assert.equal(result.media[0]!.filename, 'a.png')
    assert.equal(result.media[1]!.src, 'https://example.org/v.mp4')
    assert.deepEqual(result.media[2]!.msgtype, 'm.audio')
    assert.deepEqual(result.media[3]!.data, data)
    assert.equal(result.media[3]!.type, 'application/pdf')
  })

  test('多行文本在 formatted_body 里用 <br/>，body 保留换行', () => {
    const result = render(['第一行\n第二行'])
    assert.equal(result.body, '第一行\n第二行')
    assert.equal(result.html, '第一行<br/>第二行')
  })

  test('br 元素两边都算换行；p 段落', () => {
    assert.deepEqual(render(['a', h('br'), 'b']), {
      body: 'a\nb',
      html: 'a<br/>b',
      mentions: [],
      mentionRoom: false,
      media: [],
    })
    const paragraph = render([h('p', ['one']), h('p', ['two'])])
    assert.equal(paragraph.body, '\none\ntwo\n')
    assert.equal(paragraph.html, '<p>one</p><p>two</p>')
  })

  test('<pre> 内保留字面换行，不插 <br/>', () => {
    const result = render([h('pre', ['line1\nline2'])])
    assert.equal(result.html, '<pre>line1\nline2</pre>')
    assert.equal(result.body, '\n```\nline1\nline2\n```\n')
  })

  test('不支持的容器递归渲染子内容', () => {
    const result = render([h('div', ['a', h('b', ['b']), 'c'])])
    assert.equal(result.body, 'a**b**c')
    assert.equal(result.html, 'a<b>b</b>c')
  })
})

describe('planMessage（发送计划）', () => {
  test('文本计划自包含正文/富文本/提及', () => {
    const plan = planMessage([h('b', ['hello']), ' ', h('at', { id: '@alice:hs', name: 'alice' })])
    assert.deepEqual(plan, {
      text: {
        body: '**hello** @alice',
        html: '<b>hello</b> <a href="https://matrix.to/#/@alice:hs">alice</a>',
        mentions: ['@alice:hs'],
        mentionRoom: false,
      },
      media: [],
    })
  })

  test('replyTo 来自 quote 元素或显式参数', () => {
    const fromQuote = planMessage([h('quote', { id: '$q' }), 'reply'])
    assert.equal(fromQuote.replyTo, '$q')
    assert.equal(fromQuote.text?.body, 'reply')
    const explicit = planMessage(['reply'], { replyTo: '$explicit' })
    assert.equal(explicit.replyTo, '$explicit')
  })

  test('纯媒体计划与图文计划', () => {
    const mediaOnly = planMessage([h('img', { src: 'https://x/a.png' })])
    assert.equal(mediaOnly.text, undefined)
    assert.equal(mediaOnly.media.length, 1)
    const mixed = planMessage(['hi', h('file', { src: 'https://x/b.pdf' })])
    assert.equal(mixed.text?.body, 'hi')
    assert.equal(mixed.media[0]!.msgtype, 'm.file')
  })

  test('编辑只允许文本；含媒体或空内容直接报错', () => {
    const plan = planMessage([h('i', ['new'])], { editOf: '$old' })
    assert.equal(plan.editOf, '$old')
    assert.equal(plan.text?.body, '*new*')
    assert.throws(
      () => planMessage(['x', h('img', { src: 'https://x/a.png' })], { editOf: '$old' }),
      /can't edit a message into a media message/,
    )
    assert.throws(() => planMessage([], { editOf: '$old' }), /requires text content/)
    assert.throws(() => planMessage(['   '], { editOf: '$old' }), /requires text content/)
  })

  test('空白内容产生空计划', () => {
    assert.deepEqual(planMessage([]), { media: [] })
    assert.deepEqual(planMessage(['  \n ']), { media: [] })
  })
})
