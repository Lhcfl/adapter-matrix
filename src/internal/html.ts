import { segment } from '@satorijs/core'
import type { INode, ITag } from 'html5parser'
import { parse, SyntaxKind } from 'html5parser'

export interface FormattedBodyOptions {
  resolveMediaUrl?: (mxc: string) => string | undefined
}

function renderAttrs(attrs: Record<string, string | undefined>): string {
  return Object.entries(attrs)
    .filter((entry): entry is [string, string] => !!entry[1])
    .map(([key, value]) => ` ${key}="${segment.escape(value)}"`)
    .join('')
}

/** Matrix formatted_body HTML → Satori 元素标记字符串（纯函数）。 */
export function parseFormattedBody(html: string, options: FormattedBodyOptions = {}): string {
  let result = ''

  function selfClosing(type: string, attrs: Record<string, string | undefined>) {
    result += `<${type}${renderAttrs(attrs)}/>`
  }

  function wrap(type: string, attrs: Record<string, string | undefined>, body?: INode[] | null) {
    result += `<${type}${renderAttrs(attrs)}>`
    visit(body)
    result += `</${type}>`
  }

  function visit(nodes?: INode[] | null) {
    if (!nodes) return
    for (const node of nodes) visitNode(node)
  }

  function visitNode(node: INode) {
    if (node.type === SyntaxKind.Text) {
      result += segment.escape(decodeEntities(node.value))
      return
    }

    const tag = node as ITag
    const name = tag.name?.toLowerCase()
    const attr = (key: string) => tag.attributeMap?.[key]?.value?.value

    switch (name) {
      case 'b':
      case 'strong':
        return wrap('b', {}, tag.body)
      case 'i':
      case 'em':
        return wrap('i', {}, tag.body)
      case 'u':
        return wrap('u', {}, tag.body)
      case 's':
      case 'del':
      case 'strike':
        return wrap('s', {}, tag.body)
      case 'code':
        return wrap('code', {}, tag.body)
      case 'sup':
        return wrap('sup', {}, tag.body)
      case 'sub':
        return wrap('sub', {}, tag.body)
      case 'pre':
        return wrap('pre', { lang: attr('class')?.replace(/^language-/, '') }, tag.body)
      case 'a': {
        const href = attr('href') ?? ''
        if (href.startsWith('https://matrix.to/#/')) {
          const path = href.slice('https://matrix.to/#/'.length)
          let id = path
          try {
            id = decodeURIComponent(path)
          } catch {
            // 非法 percent 编码保留原样
          }
          if (id.startsWith('@')) {
            return selfClosing('at', { id, name: textContent(tag.body) || id })
          }
          if (id.startsWith('#') || id.startsWith('!')) {
            return selfClosing('sharp', { id, name: textContent(tag.body) || id })
          }
        }
        return wrap('a', { href }, tag.body)
      }
      case 'img': {
        const src = attr('src')
        const alt = attr('alt')
        const isEmoticon = tag.attributeMap != null && Object.hasOwn(tag.attributeMap, 'data-mx-emoticon')
        if (isEmoticon) {
          // MSC2545：src 必须是 mxc://，其他 scheme 一律不渲染
          if (!src?.startsWith('mxc://')) {
            if (alt) result += segment.escape(alt)
            return
          }
          const resolved = options.resolveMediaUrl?.(src)
          if (!resolved) {
            if (alt) result += segment.escape(alt)
            return
          }
          return selfClosing('img', {
            src: resolved,
            alt,
            title: attr('title'),
            height: attr('height'),
            'data-mx-emoticon': 'true',
          })
        }
        if (!src) {
          if (alt) result += segment.escape(alt)
          return
        }
        if (src.startsWith('mxc://')) {
          const resolved = options.resolveMediaUrl?.(src)
          if (resolved) return selfClosing('img', { src: resolved, alt })
          if (alt) result += segment.escape(alt)
          return
        }
        if (/^(data|https?):/.test(src)) return selfClosing('img', { src, alt })
        return
      }
      case 'blockquote':
        result += '> '
        return visit(tag.body)
      case 'br':
        result += '\n'
        return
      case 'hr':
        result += '\n\n'
        return
      case 'li':
        visit(tag.body)
        result += '\n'
        return
      case 'mx-reply':
        // 富回复的引用块已经由 m.relates_to 表达
        return
      case 'script':
      case 'style':
        return
      default:
        return visit(tag.body)
    }
  }

  visit(parse(html, { setAttributeMap: true }))
  return result
}

function textContent(nodes?: INode[] | null): string {
  if (!nodes) return ''
  let result = ''
  for (const node of nodes) {
    if (node.type === SyntaxKind.Text) result += decodeEntities(node.value)
    else result += textContent((node as ITag).body)
  }
  return result.trim()
}

const entities: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (source, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16))
    }
    if (entity.startsWith('#')) {
      return String.fromCodePoint(parseInt(entity.slice(1), 10))
    }
    return entities[entity] ?? source
  })
}
