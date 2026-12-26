import assert from 'node:assert/strict'
import { describe, test } from 'vitest'

import { type MediaClientLike, MediaService, parseMxc } from '../../src/client/media.ts'

function makeClient(overrides: Partial<MediaClientLike> = {}) {
  const uploads: { data: Buffer; options?: { type?: string; name?: string } }[] = []
  const mxcCalls: any[][] = []
  const fetchUrls: string[] = []
  const client: MediaClientLike = {
    async uploadContent(data, options) {
      uploads.push({ data, options })
      return { content_uri: 'mxc://hs/new' }
    },
    mxcUrlToHttp(...args) {
      mxcCalls.push(args)
      const mxc = args[0]
      const auth = args[6]
      return `https://hs.example/${auth ? 'auth' : 'legacy'}/${mxc.slice(6)}`
    },
    http: {
      async authedFetch(url) {
        fetchUrls.push(url)
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      },
    },
    ...overrides,
  }
  return { client, uploads, mxcCalls, fetchUrls }
}

const logger = { debug() {}, info() {}, warn() {}, error() {} }

describe('mxc 与媒体服务', () => {
  test('parseMxc 解析合法 mxc，非法返回 undefined', () => {
    assert.deepEqual(parseMxc('mxc://example.org/abc'), { server: 'example.org', mediaId: 'abc' })
    assert.deepEqual(parseMxc('mxc://example.org/a/b'), { server: 'example.org', mediaId: 'a/b' })
    assert.equal(parseMxc('https://example.org/x'), undefined)
    assert.equal(parseMxc('mxc://example.org'), undefined)
    assert.equal(parseMxc('mxc://example.org/'), undefined)
    assert.equal(parseMxc(undefined), undefined)
  })

  test('resolveUrl：非 mxc 原样返回；默认 legacy 直链；可切到代理', () => {
    const { client } = makeClient()
    const media = new MediaService(client, { logger })
    assert.equal(media.resolveUrl('https://example.org/x.png'), 'https://example.org/x.png')
    assert.equal(media.resolveUrl(undefined), undefined)
    assert.equal(media.resolveUrl('mxc://hs/file'), 'https://hs.example/legacy/hs/file')
    media.setProxyUrlBuilder((mxc) => `internal:matrix:bot/media?mxc=${encodeURIComponent(mxc)}`)
    assert.equal(media.resolveUrl('mxc://hs/file'), 'internal:matrix:bot/media?mxc=mxc%3A%2F%2Fhs%2Ffile')
    media.setProxyUrlBuilder(undefined)
    assert.equal(media.resolveUrl('mxc://hs/file'), 'https://hs.example/legacy/hs/file')
  })

  test('upload 传数据/类型/文件名并返回 mxc', async () => {
    const { client, uploads } = makeClient()
    const media = new MediaService(client)
    const mxc = await media.upload(new Uint8Array([9, 8]), 'image/png', 'a.png')
    assert.equal(mxc, 'mxc://hs/new')
    assert.equal(uploads.length, 1)
    assert.deepEqual([...uploads[0]!.data], [9, 8])
    assert.deepEqual(uploads[0]!.options, { type: 'image/png', name: 'a.png' })
  })

  test('upload 响应缺 content_uri 抛错', async () => {
    const { client } = makeClient({
      async uploadContent() {
        return {}
      },
    })
    const media = new MediaService(client)
    await assert.rejects(media.upload(new Uint8Array([1]), 'text/plain'), /content_uri/)
  })

  test('download 走 authenticated media URL 和 authedFetch', async () => {
    const { client, mxcCalls, fetchUrls } = makeClient()
    const media = new MediaService(client)
    const result = await media.download('mxc://hs/file')
    assert.deepEqual([...result.data], [1, 2, 3])
    assert.equal(result.type, 'image/png')
    assert.equal(fetchUrls[0], 'https://hs.example/auth/hs/file')
    // allowDirectLinks=false, allowRedirects=true, useAuthentication=true
    assert.equal(mxcCalls[0]![4], false)
    assert.equal(mxcCalls[0]![5], true)
    assert.equal(mxcCalls[0]![6], true)
  })

  test('download 非法 mxc / HTTP 错误抛错', async () => {
    const { client } = makeClient({
      async uploadContent() {
        return {}
      },
    })
    const media = new MediaService(client)
    await assert.rejects(media.download('https://example.org/file'), /invalid mxc uri/)
    await assert.rejects(media.download('mxc://hs/'), /invalid mxc uri/)

    const failing = makeClient({
      http: {
        async authedFetch() {
          return new Response(null, { status: 404 })
        },
      },
    })
    await assert.rejects(new MediaService(failing.client).download('mxc://hs/file'), /HTTP 404/)
  })
})
