import assert from 'node:assert/strict'
import { h } from '@satorijs/core'
import { describe, test } from 'vitest'

import { ElementsRenderer } from '../../src/internal/elements.ts'
import { planMessage } from '../../src/internal/outbound.ts'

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

  test('保留任意 HTML 元素与属性，不丢失未知标签；格式别名保留原标签名', () => {
    const result = render([
      h('div', { class: 'box', 'data-foo': 'bar' }, [
        h('span', { style: 'color:red' }, ['hi']),
        h('hr'),
        h('details', [h('summary', ['more'])]),
      ]),
    ])
    assert.equal(
      result.html,
      '<div class="box" data-foo="bar"><span style="color:red">hi</span><hr/><details><summary>more</summary></details></div>',
    )
    assert.equal(
      render([h('strong', ['a']), h('em', ['b']), h('del', ['c']), h('ins', ['d'])]).html,
      '<strong>a</strong><em>b</em><del>c</del><ins>d</ins>',
    )
    assert.equal(
      render([h('a', { href: 'https://x', title: 't', target: '_blank' }, ['x'])]).html,
      '<a href="https://x" title="t" target="_blank">x</a>',
    )
  })

  test('<pre> 内保留字面换行，不插 <br/>', () => {
    const result = render([h('pre', ['line1\nline2'])])
    assert.equal(result.html, '<pre>line1\nline2</pre>')
    assert.equal(result.body, '\n```\nline1\nline2\n```\n')
  })
})

const textEvent = (events: ReturnType<typeof planMessage>) => events.find((event) => !event.media)?.content ?? {}
const mediaEvent = (events: ReturnType<typeof planMessage>) => events.find((event) => event.media)

describe('planMessage（元素 → Matrix 事件）', () => {
  test('文本事件自包含正文/富文本/提及', () => {
    const events = planMessage([h('b', ['hello']), ' ', h('at', { id: '@alice:hs', name: 'alice' })])
    assert.equal(events.length, 1)
    assert.deepEqual(textEvent(events), {
      msgtype: 'm.text',
      body: '**hello** @alice',
      format: 'org.matrix.custom.html',
      formatted_body: '<b>hello</b> <a href="https://matrix.to/#/@alice:hs">alice</a>',
      'm.mentions': { user_ids: ['@alice:hs'] },
    })
  })

  test('replyTo 来自 quote 元素或显式参数', () => {
    const fromQuote = planMessage([h('quote', { id: '$q' }), 'reply'])
    assert.deepEqual(textEvent(fromQuote)['m.relates_to'], { 'm.in_reply_to': { event_id: '$q' } })
    assert.equal(textEvent(fromQuote).body, 'reply')
    const explicit = planMessage(['reply'], { replyTo: '$explicit' })
    assert.deepEqual(textEvent(explicit)['m.relates_to'], { 'm.in_reply_to': { event_id: '$explicit' } })
  })

  test('纯媒体事件与图文事件', () => {
    const mediaOnly = planMessage([h('img', { src: 'https://x/a.png' })])
    assert.equal(mediaOnly.length, 1)
    const only = mediaEvent(mediaOnly)!
    assert.equal(only.media?.[0]?.msgtype, 'm.image')
    assert.equal(only.media?.[0]?.src, 'https://x/a.png')
    assert.equal(only.content.msgtype, 'm.image')

    const mixed = planMessage([h('b', ['hi']), h('file', { src: 'https://x/b.pdf' })])
    assert.equal(mixed.length, 1)
    const media = mixed[0]!
    assert.equal(media.content.msgtype, 'm.file')
    assert.equal(media.content.body, '**hi**')
    assert.equal(media.content.format, 'org.matrix.custom.html')
    assert.equal(media.content.formatted_body, '<b>hi</b>')
    assert.equal(media.content.itemtypes, undefined)
    assert.equal(media.media?.length, 1)
    assert.equal(media.media?.[0]?.msgtype, 'm.file')
  })

  test('图文/纯媒体回复都挂在单个事件上', () => {
    const mixed = planMessage([h('quote', { id: '$q' }), 'hi', h('img', { src: 'https://x/a.png' })])
    assert.equal(mixed.length, 1)
    assert.equal(mixed[0]!.content.msgtype, 'm.image')
    assert.deepEqual(mixed[0]!.content['m.relates_to'], { 'm.in_reply_to': { event_id: '$q' } })
    assert.equal(mixed[0]!.content.body, 'hi')

    const mediaOnly = planMessage([h('quote', { id: '$q' }), h('img', { src: 'https://x/a.png' })])
    assert.equal(mediaOnly.length, 1)
    const only = mediaEvent(mediaOnly)!
    assert.deepEqual(only.content['m.relates_to'], { 'm.in_reply_to': { event_id: '$q' } })
  })

  test('MSC4274：多张媒体合成单个 gallery 事件，文本成为 caption', () => {
    const events = planMessage([
      h('b', ['photos']),
      ' ',
      h('img', { src: 'https://x/a.png' }),
      h('img', { src: 'https://x/b.png' }),
      h('video', { src: 'https://x/v.mp4' }),
    ])
    assert.equal(events.length, 1)
    const event = events[0]!
    assert.equal(event.content.msgtype, 'dm.filament.gallery')
    assert.equal(event.content.body, '**photos**')
    assert.equal(event.content.format, 'org.matrix.custom.html')
    assert.equal(event.content.formatted_body, '<b>photos</b>')
    assert.deepEqual(event.content.itemtypes, [
      { itemtype: 'm.image' },
      { itemtype: 'm.image' },
      { itemtype: 'm.video' },
    ])
    assert.equal(event.media?.length, 3)
    assert.deepEqual(
      event.media?.map((media) => media.msgtype),
      ['m.image', 'm.image', 'm.video'],
    )
  })

  test('MSC4274：纯多图 gallery 没有 caption；reply 挂在 gallery 事件上', () => {
    const events = planMessage([
      h('quote', { id: '$q' }),
      h('img', { src: 'https://x/a.png' }),
      h('img', { src: 'https://x/b.png' }),
    ])
    assert.equal(events.length, 1)
    const content = events[0]!.content
    assert.equal(content.msgtype, 'dm.filament.gallery')
    assert.equal(content.body, undefined)
    assert.deepEqual(content['m.relates_to'], { 'm.in_reply_to': { event_id: '$q' } })
    assert.deepEqual(content.itemtypes, [{ itemtype: 'm.image' }, { itemtype: 'm.image' }])
  })

  test('MSC4274：单张媒体仍发普通 m.image 事件', () => {
    const events = planMessage([h('img', { src: 'https://x/a.png' })])
    assert.equal(events.length, 1)
    assert.equal(events[0]!.content.msgtype, 'm.image')
    assert.equal(events[0]!.content.itemtypes, undefined)
  })

  test('编辑只允许文本；含媒体或空内容直接报错', () => {
    const events = planMessage([h('i', ['new'])], { editOf: '$old' })
    assert.equal(events.length, 1)
    const content = textEvent(events)
    assert.equal(content.body, '* *new*')
    assert.deepEqual(content['m.relates_to'], { rel_type: 'm.replace', event_id: '$old' })
    assert.deepEqual(content['m.new_content'], {
      msgtype: 'm.text',
      body: '*new*',
      format: 'org.matrix.custom.html',
      formatted_body: '<i>new</i>',
    })
    assert.throws(
      () => planMessage(['x', h('img', { src: 'https://x/a.png' })], { editOf: '$old' }),
      /can't edit a message into a media message/,
    )
    assert.throws(() => planMessage([], { editOf: '$old' }), /requires text content/)
    assert.throws(() => planMessage(['   '], { editOf: '$old' }), /requires text content/)
  })

  test('MSC2545：emoji / 带 data-mx-emoticon 的 img 渲染为内联自定义表情', () => {
    const events = planMessage([
      'hi ',
      h('emoji', { id: 'cat_luvs_u', name: 'cat_luvs_u', src: 'mxc://hs/cat' }),
      h('img', {
        'data-mx-emoticon': 'true',
        src: 'https://bot/media?mxc=mxc%3A%2F%2Fhs%2Fdog',
        title: 'dog',
        alt: 'a dog',
      }),
    ])
    assert.equal(events.length, 1)
    const content = textEvent(events)
    assert.equal(content.body, 'hi :cat_luvs_u::dog:')
    assert.equal(content.format, 'org.matrix.custom.html')
    assert.equal(
      content.formatted_body,
      'hi <img data-mx-emoticon src="mxc://hs/cat" alt="cat_luvs_u" title="cat_luvs_u" height="32"/><img data-mx-emoticon src="mxc://hs/dog" alt="a dog" title="dog" height="32"/>',
    )
  })

  test('MSC4144：带 profile 的文本生成 body / HTML fallback 与字段', () => {
    const events = planMessage([h('b', ['hello'])], {
      profile: { id: 'meow', displayname: 'cat', avatar_url: 'mxc://hs/cat' },
    })
    assert.deepEqual(textEvent(events), {
      msgtype: 'm.text',
      body: 'cat: **hello**',
      format: 'org.matrix.custom.html',
      formatted_body: '<strong data-mx-profile-fallback>cat: </strong><b>hello</b>',
      'com.beeper.per_message_profile': {
        id: 'meow',
        displayname: 'cat',
        avatar_url: 'mxc://hs/cat',
        has_fallback: true,
      },
    })
    const noName = planMessage(['hello'], { profile: { id: 'meow' } })
    assert.deepEqual(textEvent(noName)['com.beeper.per_message_profile'], { id: 'meow' })
  })

  test('MSC4144：编辑把 profile 放进 m.new_content；媒体带 profile 字段', () => {
    const edit = planMessage([h('i', ['new'])], {
      editOf: '$old',
      profile: { id: 'meow', displayname: 'cat' },
    })
    const content = textEvent(edit)
    assert.equal(content.body, '* cat: *new*')
    assert.deepEqual((content['m.new_content'] as any)['com.beeper.per_message_profile'], {
      id: 'meow',
      displayname: 'cat',
      has_fallback: true,
    })
    const media = mediaEvent(
      planMessage([h('img', { src: 'https://x/a.png', filename: 'a.png' })], {
        profile: { id: 'meow', displayname: 'cat' },
      }),
    )!
    assert.deepEqual(media.content['com.beeper.per_message_profile'], {
      id: 'meow',
      displayname: 'cat',
      has_fallback: true,
    })
  })

  test('空白内容不产生任何事件', () => {
    assert.deepEqual(planMessage([]), [])
    assert.deepEqual(planMessage(['  \n ']), [])
  })
})
