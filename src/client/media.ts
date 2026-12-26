import { retry } from './errors.ts'
import type { MediaUrlInfo } from './events.ts'
import type { LoggerLike } from './logger.ts'

export interface MediaClientLike {
  uploadContent(data: Buffer, options?: { type?: string; name?: string }): Promise<{ content_uri?: string }>
  mxcUrlToHttp(
    mxcUrl: string,
    width?: number,
    height?: number,
    resizeMethod?: string,
    allowDirectLinks?: boolean,
    allowRedirects?: boolean,
    useAuthentication?: boolean,
  ): string | null
  http: {
    authedFetch(url: string, options?: RequestInit): Promise<Response>
  }
}

export function parseMxc(url?: string): MediaUrlInfo | undefined {
  if (!url?.startsWith('mxc://')) return undefined
  const rest = url.slice('mxc://'.length)
  const index = rest.indexOf('/')
  if (index <= 0 || index === rest.length - 1) return undefined
  return { server: rest.slice(0, index), mediaId: rest.slice(index + 1) }
}

export interface MediaDownload {
  data: Uint8Array
  type: string
}

export interface MediaServiceOptions {
  logger?: LoggerLike
}

/** mxc 解析、上传、鉴权下载；对外展示地址可切到代理路由。 */
export class MediaService {
  private readonly client: MediaClientLike
  private readonly logger?: LoggerLike
  private proxyBuilder?: (mxc: string) => string

  constructor(client: MediaClientLike, options: MediaServiceOptions = {}) {
    this.client = client
    this.logger = options.logger
  }

  setProxyUrlBuilder(builder: ((mxc: string) => string) | undefined): void {
    this.proxyBuilder = builder
  }

  /** 给 Satori 侧的展示地址：有内部代理走代理，否则回落未鉴权下载直链。 */
  resolveUrl(mxc?: string): string | undefined {
    if (!mxc) return undefined
    if (!mxc.startsWith('mxc://')) return mxc
    if (this.proxyBuilder) return this.proxyBuilder(mxc)
    return this.client.mxcUrlToHttp(mxc, undefined, undefined, undefined, true, undefined, false) ?? undefined
  }

  async upload(data: Uint8Array, type: string, filename?: string): Promise<string> {
    const response = await retry(
      'upload',
      () => this.client.uploadContent(Buffer.from(data), { type, ...(filename ? { name: filename } : {}) }),
      { logger: this.logger },
    )
    if (!response.content_uri) throw new Error('media upload did not return a content_uri')
    return response.content_uri
  }

  /** 优先走 authenticated media 端点（带 access token），旧服务器不支持时回落到未鉴权直链。 */
  async download(mxc: string): Promise<MediaDownload> {
    if (!parseMxc(mxc)) throw new Error(`invalid mxc uri`)
    const authUrl = this.client.mxcUrlToHttp(mxc, undefined, undefined, undefined, false, true, true)
    if (!authUrl) throw new Error('failed to resolve mxc uri')
    const attempt = async (url: string): Promise<Response> => {
      const result = await this.client.http.authedFetch(url)
      if (!result.ok) {
        throw Object.assign(new Error(`media download failed: HTTP ${result.status}`), {
          httpStatus: result.status,
        })
      }
      return result
    }
    let response: Response
    try {
      response = await retry('download', () => attempt(authUrl), { logger: this.logger })
    } catch (authError) {
      const legacyUrl = this.client.mxcUrlToHttp(mxc, undefined, undefined, undefined, false, true, false)
      if (!legacyUrl || legacyUrl === authUrl) throw authError
      try {
        response = await retry('download-legacy', () => attempt(legacyUrl), { logger: this.logger })
      } catch {
        throw authError
      }
    }
    return {
      data: new Uint8Array(await response.arrayBuffer()),
      type: response.headers.get('content-type') ?? 'application/octet-stream',
    }
  }
}
