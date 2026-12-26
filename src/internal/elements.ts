import type { segment } from '@satorijs/core'

import type { OutboundMedia } from '../client/events.ts'

export interface RenderResult {
  body: string
  html?: string
  mentions: string[]
  mentionRoom: boolean
  replyTo?: string
  media: OutboundMedia[]
}

const HTML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPE[char] ?? char)
}

export function matrixUrl(id: string): string {
  return `https://matrix.to/#/${id}`
}

/** 从 mxc:// 或适配器代理 URL（?mxc=...）中取回 mxc URI。 */
function extractMxcUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  if (value.startsWith('mxc://')) return value
  try {
    const mxc = new URL(value).searchParams.get('mxc')
    if (mxc?.startsWith('mxc://')) return mxc
  } catch {
    // 不是合法 URL，忽略
  }
  return undefined
}

type Mode = 'body' | 'html'

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const HTML_TAG_NAME = /^[a-zA-Z][a-zA-Z0-9:-]*$/

function htmlAttrName(key: string): string {
  if (key === 'className') return 'class'
  if (key === 'htmlFor') return 'for'
  return key.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)
}

function renderHtmlAttrs(attrs: Record<string, unknown> | undefined): string {
  if (!attrs) return ''
  let result = ''
  for (const [rawKey, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue
    const key = htmlAttrName(rawKey)
    if (!HTML_TAG_NAME.test(key)) continue
    if (value === true) {
      result += ` ${key}`
      continue
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
      result += ` ${key}="${escapeHtml(String(value))}"`
    }
  }
  return result
}

function mediaTypeOf(type: string, mime?: string): OutboundMedia['msgtype'] {
  switch (type) {
    case 'img':
    case 'image':
      return 'm.image'
    case 'video':
      return 'm.video'
    case 'audio':
    case 'record':
      return 'm.audio'
    default:
      if (mime?.startsWith('image/')) return 'm.image'
      if (mime?.startsWith('video/')) return 'm.video'
      if (mime?.startsWith('audio/')) return 'm.audio'
      return 'm.file'
  }
}

export function msgtypeToSegment(msgtype: string): 'img' | 'video' | 'record' | 'file' {
  switch (msgtype) {
    case 'm.image':
      return 'img'
    case 'm.video':
      return 'video'
    case 'm.audio':
      return 'record'
    default:
      return 'file'
  }
}

/**
 * Satori 元素树 → 纯文本 body + formatted_body HTML（纯计算，不联网）。
 * 同一棵元素树渲染两遍（body 一遍、html 一遍），两个缓冲互不共享；
 * 媒体只在 body 那一遍收集，避免重复上传。
 */
export class ElementsRenderer {
  body = ''
  html = ''
  mentions = new Set<string>()
  mentionRoom = false
  replyTo?: string
  media: OutboundMedia[] = []

  private mode: Mode = 'body'
  private preDepth = 0

  get isEmpty(): boolean {
    return !this.body.trim() && !this.html.trim() && !this.media.length
  }

  result(): RenderResult {
    return {
      body: this.body,
      html: this.html.trim() ? this.html : undefined,
      mentions: [...this.mentions],
      mentionRoom: this.mentionRoom,
      ...(this.replyTo ? { replyTo: this.replyTo } : {}),
      media: this.media,
    }
  }

  render(elements: segment[]) {
    for (const mode of ['body', 'html'] as const) {
      this.mode = mode
      this.renderPass(elements)
    }
    this.mode = 'body'
  }

  visit(element: segment) {
    for (const mode of ['body', 'html'] as const) {
      this.mode = mode
      this.visitPass(element)
    }
    this.mode = 'body'
  }

  private renderPass(elements: segment[]) {
    for (const element of elements) {
      if (typeof element === 'string') this.text(element)
      else this.visitPass(element)
    }
  }

  private text(content: string) {
    if (this.mode === 'body') {
      this.body += content
      return
    }
    // formatted_body 是 HTML，客户端会折叠空白：\n 必须换成 <br/>，<pre> 内除外
    const escaped = escapeHtml(content)
    this.html += this.preDepth ? escaped : escaped.replace(/\n/g, '<br/>')
  }

  private format(markdown: string, tag: string, attrs: Record<string, unknown>, children: segment[]) {
    if (this.mode === 'body') {
      this.body += markdown
      this.renderPass(children)
      this.body += markdown
    } else {
      this.html += `<${tag}${renderHtmlAttrs(attrs)}>`
      this.renderPass(children)
      this.html += `</${tag}>`
    }
  }

  private renderHtmlTag(tag: string, attrs: Record<string, unknown>, children: segment[]) {
    if (!HTML_TAG_NAME.test(tag)) return this.renderPass(children)
    if (VOID_HTML_TAGS.has(tag.toLowerCase())) {
      this.html += `<${tag}${renderHtmlAttrs(attrs)}/>`
      return
    }
    this.html += `<${tag}${renderHtmlAttrs(attrs)}>`
    this.renderPass(children)
    this.html += `</${tag}>`
  }

  private visitPass(element: segment) {
    const { type, attrs, children } = element as any
    const isBody = this.mode === 'body'

    switch (type) {
      case 'text':
        return this.text(attrs.content)
      case 'b':
        return this.format('**', 'b', attrs, children)
      case 'strong':
        return this.format('**', 'strong', attrs, children)
      case 'i':
        return this.format('*', 'i', attrs, children)
      case 'em':
        return this.format('*', 'em', attrs, children)
      case 'u':
        return this.format('__', 'u', attrs, children)
      case 'ins':
        return this.format('__', 'ins', attrs, children)
      case 's':
        return this.format('~~', 's', attrs, children)
      case 'del':
        return this.format('~~', 'del', attrs, children)
      case 'strike':
        return this.format('~~', 'strike', attrs, children)
      case 'sup':
        return this.format('^', 'sup', attrs, children)
      case 'sub':
        return this.format('~', 'sub', attrs, children)
      case 'code':
        return this.format('`', 'code', attrs, children)
      case 'pre': {
        if (isBody) {
          this.body += '\n```\n'
          this.renderPass(children)
          this.body += '\n```\n'
        } else {
          const { lang, ...rest } = attrs
          this.html += `<pre${lang ? ` data-lang="${escapeHtml(String(lang))}"` : ''}${renderHtmlAttrs(rest)}>`
          this.preDepth++
          this.renderPass(children)
          this.preDepth--
          this.html += '</pre>'
        }
        return
      }
      case 'a': {
        const href = attrs.href ?? ''
        if (isBody) {
          this.body += '['
          this.renderPass(children)
          this.body += `](${href})`
        } else {
          this.renderHtmlTag('a', attrs, children)
        }
        return
      }
      case 'br':
        if (isBody) this.body += '\n'
        else this.renderHtmlTag('br', attrs, children)
        return
      case 'p': {
        if (isBody) {
          if (!this.body.endsWith('\n')) this.body += '\n'
          this.renderPass(children)
          if (!this.body.endsWith('\n')) this.body += '\n'
        } else {
          this.renderHtmlTag('p', attrs, children)
        }
        return
      }
      case 'at': {
        if (attrs.type === 'all') {
          this.mentionRoom = true
          if (isBody) this.body += '@room'
          else this.html += `<a href="${matrixUrl('@room')}">@room</a>`
          return
        }
        if (!attrs.id) return this.renderPass(children)
        this.mentions.add(attrs.id)
        const name = attrs.name || attrs.id
        if (isBody) this.body += `@${name}`
        else this.html += `<a href="${escapeHtml(matrixUrl(attrs.id))}">${escapeHtml(name)}</a>`
        return
      }
      case 'sharp': {
        if (!attrs.id) return this.renderPass(children)
        const name = attrs.name || attrs.id
        if (isBody) this.body += `#${name}`
        else this.html += `<a href="${escapeHtml(matrixUrl(attrs.id))}">#${escapeHtml(name)}</a>`
        return
      }
      case 'quote':
        this.replyTo = attrs.id
        return
      case 'template':
      case 'message':
        return this.renderPass(children)
      case 'emoji':
      case 'img':
      case 'image':
      case 'video':
      case 'audio':
      case 'record':
      case 'file': {
        const isEmoticon =
          type === 'emoji' ||
          attrs['data-mx-emoticon'] !== undefined ||
          attrs.dataMxEmoticon !== undefined ||
          attrs.emoticon !== undefined
        if (isEmoticon && (type === 'emoji' || type === 'img' || type === 'image')) {
          const mxc = extractMxcUrl(attrs.src || attrs.url || attrs.mxc || attrs.id)
          const idIsName = typeof attrs.id === 'string' && !extractMxcUrl(attrs.id)
          const shortcode = String(
            attrs.shortcode || attrs.title || (idIsName ? attrs.id : undefined) || attrs.name || 'emote',
          )
          const alt = String(attrs.alt || attrs.name || shortcode)
          if (isBody) {
            this.body += `:${shortcode}:`
            return
          }
          if (!mxc) {
            this.html += escapeHtml(`:${shortcode}:`)
            return
          }
          this.html += `<img data-mx-emoticon src="${escapeHtml(mxc)}" alt="${escapeHtml(alt)}" title="${escapeHtml(shortcode)}" height="32"/>`
          return
        }
        const src = attrs.src || attrs.url
        if (!src && !attrs.data) return this.renderPass(children)
        if (isBody) {
          this.media.push({
            ...(src ? { src } : {}),
            ...(attrs.data ? { data: attrs.data } : {}),
            ...(attrs.type ? { type: attrs.type } : {}),
            ...(attrs.filename || attrs.title ? { filename: attrs.filename || attrs.title } : {}),
            msgtype: mediaTypeOf(type, attrs.type),
          })
        }
        return
      }
      default: {
        if (isBody) return this.renderPass(children)
        if (typeof type !== 'string') return this.renderPass(children)
        return this.renderHtmlTag(type, attrs, children)
      }
    }
  }
}
