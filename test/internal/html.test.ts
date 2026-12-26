import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import { decodeEntities, parseFormattedBody } from '../../src/internal/html.ts'

const resolveMediaUrl = (mxc: string) => mxc.replace('mxc://', 'https://hs/_matrix/media/v3/download/')
const options = { resolveMediaUrl }

describe('formatted_body HTML 解析', () => {
  test('粗体 / 行内代码 / 换行', () => {
    const content = parseFormattedBody('<b>hi</b> <code>x</code><br/>next', options)
    assert.equal(content, '<b>hi</b> <code>x</code>\nnext')
  })

  test('斜体 / 下划线 / 删除线 / 上下标 / pre', () => {
    const content = parseFormattedBody(
      '<i>a</i><em>b</em><u>c</u><del>d</del><sup>1</sup><sub>2</sub><pre class="language-ts">x\ny</pre>',
      options,
    )
    assert.equal(content, '<i>a</i><i>b</i><u>c</u><s>d</s><sup>1</sup><sub>2</sub><pre lang="ts">x\ny</pre>')
  })

  test('matrix.to 用户链接变成 at，房间链接变成 sharp', () => {
    assert.equal(
      parseFormattedBody('<a href="https://matrix.to/#/@alice:example.org">alice</a> hi', options),
      '<at id="@alice:example.org" name="alice"/> hi',
    )
    assert.equal(
      parseFormattedBody('<a href="https://matrix.to/#/#room:example.org">#room</a>', options),
      '<sharp id="#room:example.org" name="#room"/>',
    )
    assert.equal(
      parseFormattedBody('<a href="https://matrix.to/#/!abc:example.org">!abc</a>', options),
      '<sharp id="!abc:example.org" name="!abc"/>',
    )
    // 用户名里的冒号等被 percent-encode 也能解出来
    assert.equal(
      parseFormattedBody('<a href="https://matrix.to/#/%40alice%3Aexample.org">alice</a>', options),
      '<at id="@alice:example.org" name="alice"/>',
    )
    assert.equal(
      parseFormattedBody('<a href="https://example.org">site</a>', options),
      '<a href="https://example.org">site</a>',
    )
  })

  test('富回复的 mx-reply 块被忽略', () => {
    const html = '<mx-reply><blockquote>quoted</blockquote></mx-reply>actual'
    assert.equal(parseFormattedBody(html, options), 'actual')
  })

  test('mxc 图片地址走 resolver；解析不了时退化成 alt', () => {
    assert.equal(
      parseFormattedBody('<img src="mxc://example.org/abc" alt="x"/>', options),
      '<img src="https://hs/_matrix/media/v3/download/example.org/abc" alt="x"/>',
    )
    assert.equal(parseFormattedBody('<img src="mxc://example.org/abc" alt="x"/>'), 'x')
    assert.equal(
      parseFormattedBody('<img src="https://example.org/a.png" alt="a"/>', options),
      '<img src="https://example.org/a.png" alt="a"/>',
    )
    assert.equal(parseFormattedBody('<img src="javascript:alert(1)" alt="bad"/>', options), '')
  })

  test('MSC2545 custom emote：仅渲染 mxc://，保留 alt/title/height', () => {
    assert.equal(
      parseFormattedBody(
        '<img data-mx-emoticon src="mxc://example.org/cat" alt="a cat" title="cat_luvs_u" height="32"/>',
        options,
      ),
      '<img src="https://hs/_matrix/media/v3/download/example.org/cat" alt="a cat" title="cat_luvs_u" height="32" data-mx-emoticon="true"/>',
    )
    assert.equal(
      parseFormattedBody('<img data-mx-emoticon="" src="mxc://example.org/cat" alt="cat"/>', options),
      '<img src="https://hs/_matrix/media/v3/download/example.org/cat" alt="cat" data-mx-emoticon="true"/>',
    )
    assert.equal(
      parseFormattedBody('<img data-mx-emoticon src="https://example.org/x.png" alt="fallback"/>', options),
      'fallback',
    )
    assert.equal(parseFormattedBody('<img data-mx-emoticon src="javascript:alert(1)"/>', options), '')
  })

  test('blockquote / 列表 / hr / script / 未知容器', () => {
    assert.equal(parseFormattedBody('<blockquote>q</blockquote>', options), '> q')
    assert.equal(parseFormattedBody('<ul><li>a</li><li>b</li></ul>', options), 'a\nb\n')
    assert.equal(parseFormattedBody('a<hr/>b', options), 'a\n\nb')
    assert.equal(parseFormattedBody('<script>alert(1)</script><style>x</style><span>ok</span>', options), 'ok')
  })

  test('实体解码与文本转义', () => {
    assert.equal(decodeEntities('a &amp; b &#65; &#x42; &unknown;'), 'a & b A B &unknown;')
    assert.equal(parseFormattedBody('a &lt;b&gt; &amp; c', options), 'a &lt;b&gt; &amp; c')
  })
})
