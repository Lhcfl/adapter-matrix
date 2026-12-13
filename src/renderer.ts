import { h, segment } from '@satorijs/core'

export interface PendingMedia {
  src?: string
  data?: Uint8Array
  type?: string
  filename?: string
  /** m.image / m.video / m.audio / m.file */
  msgtype: string
}

export interface RenderResult {
  body: string
  html?: string
  mentions: string[]
  mentionRoom: boolean
  replyTo?: string
  media: PendingMedia[]
}

const ESCAPE_REGEXP = /[\\`*_[\]~]/g
const HTML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeMarkdown(text: string): string {
  return text.replace(ESCAPE_REGEXP, '\\$&')
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPE[char] ?? char)
}

export function matrixUrl(id: string): string {
  return `https://matrix.to/#/${id}`
}

type Mode = 'body' | 'html'

/**
 * 把 Satori 元素渲染成 Matrix 消息内容（plain body + formatted_body HTML）。
 * 纯计算，不做任何 IO；媒体只记录下来交给 encoder 上传。
 *
 * 同一棵元素树渲染两遍：一遍产出 markdown 风格的 body，一遍产出 HTML。
 * 这样两个缓冲各自独立，避免「边渲染边拼两个缓冲」导致的重复输出。
 */
export class MatrixRenderer {
  body = ''
  html = ''
  mentions = new Set<string>()
  mentionRoom = false
  replyTo?: string
  media: PendingMedia[] = []

  private mode: Mode = 'body'

  /** <pre> 嵌套层数；里面保留字面换行 */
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
      replyTo: this.replyTo,
      media: this.media,
    }
  }

  /** 渲染一批元素（两遍） */
  async render(elements: h[]) {
    for (const mode of ['body', 'html'] as const) {
      this.mode = mode
      await this.renderPass(elements)
    }
    this.mode = 'body'
  }

  /** 渲染单个元素（两遍），encoder 的 visit 走这里 */
  async visit(element: segment) {
    for (const mode of ['body', 'html'] as const) {
      this.mode = mode
      await this.visitPass(element)
    }
    this.mode = 'body'
  }

  private async renderPass(elements: h[]) {
    for (const element of elements) {
      if (typeof element === 'string') this.text(element)
      else await this.visitPass(element)
    }
  }

  private text(content: string) {
    if (this.mode === 'body') {
      this.body += content
      return
    }
    // formatted_body 是 HTML，客户羷会折叠空白：`\n` 必须换成 <br/>，
    // 否则多行消息在客户端显示成一整段（<pre> 里除外，那里换行本身有意义）
    const escaped = escapeHtml(content)
    this.html += this.preDepth ? escaped : escaped.replace(/\n/g, '<br/>')
  }

  private async formatBody(markdown: string, tag: string, children: h[]) {
    if (this.mode === 'body') {
      this.body += markdown
      await this.renderPass(children)
      this.body += markdown
    } else {
      this.html += `<${tag}>`
      await this.renderPass(children)
      this.html += `</${tag}>`
    }
  }

  private async visitPass(element: segment) {
    const { type, attrs, children } = element
    const isBody = this.mode === 'body'

    switch (type) {
      case 'text':
        return this.text(attrs.content)
      case 'b':
      case 'strong':
        return this.formatBody('**', 'b', children)
      case 'i':
      case 'em':
        return this.formatBody('*', 'i', children)
      case 'u':
      case 'ins':
        return this.formatBody('__', 'u', children)
      case 's':
      case 'del':
        return this.formatBody('~~', 's', children)
      case 'sup':
        return this.formatBody('^', 'sup', children)
      case 'sub':
        return this.formatBody('~', 'sub', children)
      case 'code':
        return this.formatBody('`', 'code', children)
      case 'pre': {
        if (isBody) {
          this.body += '\n```\n'
          await this.renderPass(children)
          this.body += '\n```\n'
        } else {
          this.html += attrs.lang ? `<pre data-lang="${escapeHtml(attrs.lang)}">` : '<pre>'
          this.preDepth++
          await this.renderPass(children)
          this.preDepth--
          this.html += '</pre>'
        }
        return
      }
      case 'a': {
        const href = attrs.href ?? ''
        if (isBody) {
          this.body += '['
          await this.renderPass(children)
          this.body += `](${href})`
        } else {
          this.html += `<a href="${escapeHtml(href)}">`
          await this.renderPass(children)
          this.html += '</a>'
        }
        return
      }
      case 'br':
        if (isBody) this.body += '\n'
        else this.html += '<br/>'
        return
      case 'p': {
        if (isBody) {
          if (!this.body.endsWith('\n')) this.body += '\n'
          await this.renderPass(children)
          if (!this.body.endsWith('\n')) this.body += '\n'
        } else {
          this.html += '<p>'
          await this.renderPass(children)
          this.html += '</p>'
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
      case 'img':
      case 'image':
      case 'video':
      case 'audio':
      case 'record':
      case 'file': {
        const src = attrs.src || attrs.url
        if (!src) return this.renderPass(children)
        // 只在 body 那一遍收集，避免重复上传
        if (isBody) {
          this.media.push({
            src,
            data: attrs.data,
            type: attrs.type,
            filename: attrs.filename || attrs.title,
            msgtype: mediaTypeOf(type, attrs.type),
          })
        }
        return
      }
      default:
        return this.renderPass(children)
    }
  }
}

function mediaTypeOf(type: string, mime?: string): string {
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
