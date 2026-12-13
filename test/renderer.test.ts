import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { h } from '@satorijs/core'

import { MatrixRenderer } from '../src/renderer.ts'
import { decodeEntities, parseFormattedBody } from '../src/decoder.ts'

async function render(elements: h[]) {
  const renderer = new MatrixRenderer()
  await renderer.render(elements)
  return renderer.result()
}

/** parseFormattedBody 只需要 connection.mediaUrl，用最小 stub 顶掉整个 bot */
const fakeBot = {
  connection: {
    mediaUrl: (mxc?: string) => mxc?.replace('mxc://', 'https://hs/_matrix/media/v3/download/'),
  },
} as any

describe('MatrixRenderer', () => {
  test('纯文本', async () => {
    const result = await render(['hello <world>'])
    assert.equal(result.body, 'hello <world>')
    assert.equal(result.html, 'hello &lt;world&gt;')
  })

  test('格式化标记同时产出 markdown body 和 HTML', async () => {
    const result = await render([
      h('b', ['bold']),
      ' ',
      h('i', ['italic']),
      ' ',
      h('code', ['code']),
      ' ',
      h('s', ['gone']),
    ])
    assert.equal(result.body, '**bold** *italic* `code` ~~gone~~')
    assert.equal(result.html, '<b>bold</b> <i>italic</i> <code>code</code> <s>gone</s>')
  })

  test('链接', async () => {
    const result = await render([h('a', { href: 'https://example.org' }, ['site'])])
    assert.equal(result.body, '[site](https://example.org)')
    assert.equal(result.html, '<a href="https://example.org">site</a>')
  })

  test('at 元素产生 mentions 和 matrix.to 链接', async () => {
    const result = await render([
      h('at', { id: '@alice:example.org', name: 'alice' }),
      ' hi',
      h('at', { type: 'all' }),
    ])
    assert.deepEqual(result.mentions, ['@alice:example.org'])
    assert.equal(result.mentionRoom, true)
    assert.equal(result.body, '@alice hi@room')
    assert.ok(result.html.includes('https://matrix.to/#/@alice:example.org'))
  })

  test('quote 元素转成 m.in_reply_to', async () => {
    const result = await render([h('quote', { id: '$abc' }), 'reply'])
    assert.equal(result.replyTo, '$abc')
    assert.equal(result.body, 'reply')
  })

  test('媒体元素进入待上传队列', async () => {
    const result = await render([
      'see',
      h('img', { src: 'https://example.org/a.png' }),
      h('file', { src: 'https://example.org/b.pdf' }),
    ])
    assert.equal(result.body, 'see')
    assert.deepEqual(result.media.map((m) => m.msgtype), ['m.image', 'm.file'])
  })

  test('多行文本在 formatted_body 里用 <br/>，body 保留 \\n', async () => {
    const result = await render(['第一行\n第二行'])
    assert.equal(result.body, '第一行\n第二行')
    assert.equal(result.html, '第一行<br/>第二行')
  })

  test('br 元素两边都算换行', async () => {
    const result = await render(['a', h('br'), 'b'])
    assert.equal(result.body, 'a\nb')
    assert.equal(result.html, 'a<br/>b')
  })

  test('<pre> 里保留字面换行，不插 <br/>', async () => {
    const result = await render([h('pre', ['line1\nline2'])])
    assert.equal(result.html, '<pre>line1\nline2</pre>')
  })
})

describe('parseFormattedBody', () => {
  test('粗体 / 行内代码 / 换行', () => {
    const content = parseFormattedBody(fakeBot, '<b>hi</b> <code>x</code><br/>next')
    assert.equal(content, '<b>hi</b> <code>x</code>\nnext')
  })

  test('matrix.to 用户链接变成 at', () => {
    const content = parseFormattedBody(
      fakeBot,
      '<a href="https://matrix.to/#/@alice:example.org">alice</a> hi',
    )
    assert.equal(content, '<at id="@alice:example.org" name="alice"/> hi')
  })

  test('房间链接变成 sharp', () => {
    const content = parseFormattedBody(fakeBot, '<a href="https://matrix.to/#/#room:example.org">#room</a>')
    assert.equal(content, '<sharp id="#room:example.org" name="#room"/>')
  })

  test('富回复的 mx-reply 块被忽略', () => {
    const html = '<mx-reply><blockquote>quoted</blockquote></mx-reply>actual'
    assert.equal(parseFormattedBody(fakeBot, html), 'actual')
  })

  test('mxc 图片地址被替换成下载地址', () => {
    const content = parseFormattedBody(fakeBot, '<img src="mxc://example.org/abc" alt="x"/>')
    assert.equal(content, '<img src="https://hs/_matrix/media/v3/download/example.org/abc" alt="x"/>')
  })

  test('实体解码', () => {
    assert.equal(decodeEntities('a &amp; b &#65; &#x42; &unknown;'), 'a & b A B &unknown;')
  })

  test('未加格式的消息里的尖括号被转义', () => {
    const content = parseFormattedBody(fakeBot, 'a &lt;b&gt;')
    assert.equal(content, 'a &lt;b&gt;')
  })
})
