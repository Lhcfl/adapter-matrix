import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import type { LoggerLike } from './logger.ts'

export interface StoredSession {
  accessToken: string
  userId: string
  deviceId?: string
}

export interface StorageData {
  syncToken?: string
  filterId?: string
  session?: StoredSession
  [key: string]: unknown
}

export function filterNameForUser(userId: string): string {
  return `FILTER_SYNC_${userId}`
}

/**
 * dataDir 持久化：只保存 sync token / filter id / 密码模式的会话凭证。
 * 密码、恢复密钥永远不经过这里；未知字段会原样保留，兼容旧版 storage.json。
 */
export class Storage {
  readonly dataDir?: string
  readonly file?: string
  private readonly logger?: LoggerLike
  private queue: Promise<void> = Promise.resolve()

  constructor(dataDir?: string, logger?: LoggerLike) {
    this.dataDir = dataDir ? path.resolve(dataDir) : undefined
    this.file = this.dataDir ? path.join(this.dataDir, 'storage.json') : undefined
    this.logger = logger
  }

  get cryptoDir(): string | undefined {
    return this.dataDir ? path.join(this.dataDir, 'crypto') : undefined
  }

  get cryptoSnapshotFile(): string | undefined {
    return this.cryptoDir ? path.join(this.cryptoDir, 'store.bin') : undefined
  }

  async load(): Promise<StorageData> {
    if (!this.file) return {}
    try {
      const text = await readFile(this.file, 'utf8')
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return parsed as StorageData
    } catch (error: any) {
      if (error?.code === 'ENOENT') return {}
      this.logger?.warn?.('failed to read storage file %s: %s', this.file, error?.message ?? error)
      return {}
    }
  }

  async loadSession(): Promise<StoredSession | undefined> {
    const data = await this.load()
    const session = data.session
    if (!session || typeof session !== 'object') return undefined
    if (typeof session.accessToken !== 'string' || typeof session.userId !== 'string') return undefined
    if (session.deviceId !== undefined && typeof session.deviceId !== 'string') return undefined
    return {
      accessToken: session.accessToken,
      userId: session.userId,
      ...(session.deviceId ? { deviceId: session.deviceId } : {}),
    }
  }

  saveSession(session: StoredSession): Promise<void> {
    const sanitized: StoredSession = {
      accessToken: session.accessToken,
      userId: session.userId,
      ...(session.deviceId ? { deviceId: session.deviceId } : {}),
    }
    return this.mutate((data) => {
      data.session = sanitized
    })
  }

  clearSession(): Promise<void> {
    return this.mutate((data) => {
      delete data.session
    })
  }

  saveSyncState(state: { syncToken?: string; filterId?: string }): Promise<void> {
    return this.mutate((data) => {
      if (state.syncToken !== undefined) data.syncToken = state.syncToken
      if (state.filterId !== undefined) data.filterId = state.filterId
    })
  }

  /** 等待队列里的写入完成（优雅停机时保证 sync token/会话已落盘）。 */
  async flush(): Promise<void> {
    await this.queue
  }

  /** 写入串行化：每次读、改、写都必须排队，避免并发 sync 事件写坏文件；失败只警告不致命。 */
  private mutate(update: (data: StorageData) => void): Promise<void> {
    const file = this.file
    if (!file) return Promise.resolve()
    const task = this.queue.then(async () => {
      const data = await this.load()
      update(data)
      await mkdir(path.dirname(file), { recursive: true })
      const temp = `${file}.tmp`
      await writeFile(temp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
      await chmod(temp, 0o600).catch(() => {})
      await rename(temp, file)
      await chmod(file, 0o600).catch(() => {})
    })
    const guarded = task.catch((error) => {
      this.logger?.warn?.('failed to persist storage file %s: %s', file, (error as Error)?.message ?? error)
    })
    this.queue = guarded
    return guarded
  }
}
