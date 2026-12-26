import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { deserialize, serialize } from 'node:v8'

import { decodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'

import type { CryptoCallbacksLike } from './bootstrap.ts'
import type { LoggerLike } from './logger.ts'

export class VerificationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'VerificationError'
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function validateRecoveryKey(recoveryKey: string): Uint8Array {
  try {
    return decodeRecoveryKey(recoveryKey)
  } catch {
    throw new VerificationError('invalid recovery key format')
  }
}

/**
 * 用恢复密钥构造 secret storage 取密钥回调。
 * 解码后的密钥只留在闭包里；错误信息不包含密钥内容。
 */
export function createRecoveryKeyCallbacks(recoveryKey: string): CryptoCallbacksLike {
  const key = validateRecoveryKey(recoveryKey)
  return {
    getSecretStorageKey: async ({ keys }) => {
      const ids = Object.keys(keys ?? {})
      if (!ids.length) return null
      const keyId = ids[0]!
      return [keyId, key]
    },
  }
}

export interface CrossSigningStatusLike {
  privateKeysInSecretStorage: boolean
  privateKeysCachedLocally: {
    masterKey: boolean
    userSigningKey: boolean
    selfSigningKey: boolean
  }
}

export interface DeviceVerificationStatusLike {
  signedByOwner: boolean
  crossSigningVerified: boolean
}

export interface CryptoLike {
  getCrossSigningStatus(): Promise<CrossSigningStatusLike>
  bootstrapCrossSigning(options: { setupNewCrossSigning?: boolean }): Promise<void>
  crossSignDevice(deviceId: string): Promise<void>
  getUserDeviceInfo(userIds: string[], downloadUncached?: boolean): Promise<unknown>
  getDeviceVerificationStatus(userId: string, deviceId: string): Promise<DeviceVerificationStatusLike | null>
}

export interface SecretStorageLike {
  get(name: string): Promise<string | undefined>
  getDefaultKeyId(): Promise<string | null>
  hasKey?(keyId?: string): Promise<boolean>
}

export interface VerificationTarget {
  getUserId(): string | null
  getDeviceId(): string | null
  getCrypto(): CryptoLike | undefined
  secretStorage: SecretStorageLike
}

export interface VerifyDeviceOptions {
  recoveryKey: string
  logger?: LoggerLike
  /** 签名上传后刷新本地设备 keys 并检查验证状态的最大尝试次数 */
  refreshAttempts?: number
  refreshRetryDelayMs?: number
}

/**
 * 密码 + 恢复密钥登录后的设备验证：
 * 1. 账号存在 secret storage 默认密钥
 * 2. 用恢复密钥解密 secret storage 里的交叉签名主密钥（验证恢复密钥正确）
 * 3. 缺本地交叉签名私钥时从 secret storage 导入（不允许悄悄生成新密钥）
 * 4. 给当前设备签名并检查交叉签名验证状态
 */
export async function verifyPasswordDevice(target: VerificationTarget, options: VerifyDeviceOptions): Promise<void> {
  // 先校验格式，避免把明显错误的密钥传给 SDK
  validateRecoveryKey(options.recoveryKey)

  const crypto = target.getCrypto()
  if (!crypto) throw new VerificationError('crypto is not initialized; run initRustCrypto first')
  const userId = target.getUserId()
  const deviceId = target.getDeviceId()
  if (!userId) throw new VerificationError('cannot verify device: current userId is unknown')
  if (!deviceId) throw new VerificationError('cannot verify device: current deviceId is unknown')

  const defaultKeyId = await target.secretStorage.getDefaultKeyId()
  if (!defaultKeyId) {
    throw new VerificationError('account has no default secret storage key (set up secret storage first)')
  }
  if (target.secretStorage.hasKey && !(await target.secretStorage.hasKey(defaultKeyId))) {
    throw new VerificationError(`secret storage key ${defaultKeyId} is not available`)
  }

  const status = await crypto.getCrossSigningStatus()
  if (!status.privateKeysInSecretStorage) {
    throw new VerificationError('account does not have cross-signing keys stored in secret storage')
  }

  // 真正解密一次主密钥，确保恢复密钥能解锁 secret storage（错误密钥会在这里失败）
  let masterKey: string | undefined
  try {
    masterKey = await target.secretStorage.get('m.cross_signing.master')
  } catch (error) {
    throw new VerificationError('failed to unlock secret storage with recovery key', { cause: error })
  }
  if (!masterKey) {
    throw new VerificationError('cross-signing master key is not stored in secret storage')
  }

  const local = status.privateKeysCachedLocally
  try {
    if (!local.masterKey || !local.userSigningKey || !local.selfSigningKey) {
      await crypto.bootstrapCrossSigning({ setupNewCrossSigning: false })
    }
    await crypto.crossSignDevice(deviceId)
  } catch (error) {
    throw new VerificationError('failed to import cross-signing keys or sign current device', { cause: error })
  }

  // 签名上传成功后必须重新拉取自己的设备 keys，Rust crypto 本地设备缓存才会带上交叉签名；
  // 服务端 keys/query 可能有短暂缓存延迟，因此小步重试几次刷新。
  const attempts = Math.max(1, options.refreshAttempts ?? 5)
  const retryDelayMs = Math.max(0, options.refreshRetryDelayMs ?? 200)
  let verification: DeviceVerificationStatusLike | null = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await crypto.getUserDeviceInfo([userId], true)
      verification = await crypto.getDeviceVerificationStatus(userId, deviceId)
    } catch (error) {
      if (attempt === attempts - 1) {
        throw new VerificationError('failed to refresh device keys after signing', { cause: error })
      }
    }
    if (verification?.signedByOwner && verification.crossSigningVerified) break
    if (attempt < attempts - 1) await delay(retryDelayMs)
  }
  if (!verification?.signedByOwner || !verification.crossSigningVerified) {
    throw new VerificationError('device is still not cross-signing verified after signing')
  }
  options.logger?.info?.('Matrix device %s is verified by cross-signing', deviceId)
}

interface IndexedDbSnapshot {
  version: 1
  databases: {
    name: string
    version: number
    stores: {
      name: string
      keyPath: unknown
      autoIncrement: boolean
      records: { key: unknown; value: unknown }[]
    }[]
  }[]
}

const PERSISTENT_IDB_KEYS = [
  'IDBKeyRange',
  'IDBCursor',
  'IDBCursorWithValue',
  'IDBDatabase',
  'IDBIndex',
  'IDBObjectStore',
  'IDBOpenDBRequest',
  'IDBRequest',
  'IDBTransaction',
  'IDBVersionChangeEvent',
]

/**
 * matrix-js-sdk 的 Rust crypto 依赖 IndexedDB，而 Node 没有原生 IndexedDB。
 * 这里用 fake-indexeddb 提供实现，并在事务完成后把数据库内容快照到 dataDir。
 * 启动时把快照回放进同一个数据库，保证设备密钥/交叉签名状态跨重启保留。
 */
export class PersistentIndexedDB {
  readonly snapshotFile: string
  private readonly logger?: LoggerLike
  private factory: any
  private readonly databases = new Set<any>()
  private readonly patched = new WeakSet<object>()
  private readonly closed = new WeakSet<object>()
  private readonly restored = new Set<string>()
  private dumpTimer?: ReturnType<typeof setTimeout>
  private dumpChain: Promise<void> = Promise.resolve()
  private suppressing = false

  constructor(factory: any, snapshotFile: string, logger?: LoggerLike) {
    this.factory = factory
    this.snapshotFile = snapshotFile
    this.logger = logger
  }

  static async create(snapshotFile: string, logger?: LoggerLike): Promise<PersistentIndexedDB> {
    const fake: any = await import('fake-indexeddb')
    const globalScope = globalThis as any
    for (const key of PERSISTENT_IDB_KEYS) {
      if (!(key in globalScope)) globalScope[key] = fake[key]
    }
    const factory = new fake.IDBFactory()
    const runtime = new PersistentIndexedDB(factory, snapshotFile, logger)
    runtime.patchFactory()
    globalScope.indexedDB = factory
    return runtime
  }

  private patchFactory(): void {
    const originalOpen = this.factory.open.bind(this.factory)
    this.factory.open = (name: string, version?: number) => {
      const request = originalOpen(name, version)
      let userSuccess: ((event: any) => void) | null = null
      let started = false
      const dispatch = (event: any) => {
        if (started) return
        started = true
        const db = request.result
        if (!db) {
          userSuccess?.(event)
          return
        }
        this.patchDatabase(db)
        void this.restoreDatabase(name, db)
          .then(() => {
            userSuccess?.(event)
          })
          .catch((error) => {
            this.logger?.warn?.('failed to restore crypto store: %s', (error as Error)?.message ?? error)
            userSuccess?.(event)
          })
      }
      const originalAddEventListener = request.addEventListener?.bind(request)
      Object.defineProperty(request, 'onsuccess', {
        configurable: true,
        get() {
          return dispatch
        },
        set(handler: ((event: any) => void) | null) {
          userSuccess = handler
        },
      })
      if (request.addEventListener) {
        request.addEventListener = (type: string, callback: any, options: any) => {
          if (type === 'success') {
            userSuccess = callback
            return
          }
          return originalAddEventListener(type, callback, options)
        }
      }
      return request
    }
  }

  private patchDatabase(db: any): void {
    this.databases.add(db)
    if (this.patched.has(db)) return
    this.patched.add(db)
    const originalTransaction = db.transaction.bind(db)
    const originalClose = db.close.bind(db)
    db.transaction = (storeNames: any, mode?: string, options?: any) => {
      const tx = originalTransaction(storeNames, mode, options)
      if (mode === 'readwrite' && !this.suppressing) {
        tx.addEventListener('complete', () => {
          this.scheduleDump()
        })
      }
      return tx
    }
    db.close = () => {
      if (this.closed.has(db)) return originalClose()
      this.closed.add(db)
      // 关闭前先把当前连接的事务快照挂到写回队列（async 函数在首个 await 前同步创建事务）
      try {
        const dump = this.dumpDatabase(db).then(() => undefined)
        this.dumpChain = this.dumpChain
          .then(() => dump)
          .catch((error) => {
            this.logger?.warn?.('failed to persist crypto store snapshot: %s', (error as Error)?.message ?? error)
          })
      } catch {
        // 连接已不可用时忽略，flush 会尝试其他连接
      }
      return originalClose()
    }
  }

  private async restoreDatabase(name: string, db: any): Promise<void> {
    if (this.restored.has(name)) return
    const snapshot = await this.readSnapshot()
    const saved = snapshot?.databases.filter((entry) => entry.name === name).sort((a, b) => b.version - a.version)[0]
    if (!saved?.stores.length) return

    const storeNames = saved.stores
      .map((store) => store.name)
      .filter((storeName) => db.objectStoreNames.contains(storeName))
    // 首次打开可能还是空 schema（version 1），等 wasm 建表后的连接再回放
    if (!storeNames.length) return
    this.restored.add(name)

    this.suppressing = true
    try {
      const tx = db.transaction(storeNames, 'readwrite')
      const done = transactionDone(tx)
      for (const savedStore of saved.stores) {
        if (!db.objectStoreNames.contains(savedStore.name)) continue
        const store = tx.objectStore(savedStore.name)
        store.clear()
        for (const record of savedStore.records) {
          if (store.keyPath === null) store.put(record.value, record.key)
          else store.put(record.value)
        }
      }
      await done
    } finally {
      this.suppressing = false
    }
  }

  private async readSnapshot(): Promise<IndexedDbSnapshot | undefined> {
    try {
      const buffer = await readFile(this.snapshotFile)
      const parsed = deserialize(buffer) as IndexedDbSnapshot
      if (parsed?.version !== 1 || !Array.isArray(parsed.databases)) return undefined
      return parsed
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.('failed to read crypto store snapshot: %s', error?.message ?? error)
      }
      return undefined
    }
  }

  scheduleDump(): void {
    if (this.dumpTimer) clearTimeout(this.dumpTimer)
    this.dumpTimer = setTimeout(() => {
      this.dumpTimer = undefined
      this.dumpChain = this.dumpChain
        .then(() => this.dumpNow())
        .catch((error) => {
          this.logger?.warn?.('failed to persist crypto store snapshot: %s', (error as Error)?.message ?? error)
        })
    }, 50)
  }

  async flush(): Promise<void> {
    if (this.dumpTimer) {
      clearTimeout(this.dumpTimer)
      this.dumpTimer = undefined
    }
    this.dumpChain = this.dumpChain.then(() => this.dumpNow())
    await this.dumpChain
  }

  private async dumpDatabase(
    db: any,
  ): Promise<{ name: string; version: number; stores: IndexedDbSnapshot['databases'][number]['stores'] } | undefined> {
    try {
      if (!db.objectStoreNames?.length) return undefined
      const stores: IndexedDbSnapshot['databases'][number]['stores'] = []
      const storeNames = Array.from(db.objectStoreNames) as string[]
      const tx = db.transaction(storeNames, 'readonly')
      const done = transactionDone(tx)
      for (const storeName of storeNames) {
        const store = tx.objectStore(storeName)
        const records: { key: unknown; value: unknown }[] = []
        if (typeof store.getAllRecords === 'function') {
          const request = store.getAllRecords()
          await requestDone(request)
          for (const record of request.result ?? []) {
            records.push({ key: record.key, value: record.value })
          }
        } else {
          const keysRequest = store.getAllKeys()
          const valuesRequest = store.getAll()
          await Promise.all([requestDone(keysRequest), requestDone(valuesRequest)])
          const keys = keysRequest.result ?? []
          const values = valuesRequest.result ?? []
          for (let index = 0; index < values.length; index++) {
            records.push({ key: keys[index], value: values[index] })
          }
        }
        stores.push({
          name: storeName,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          records,
        })
      }
      await done
      return { name: db.name, version: db.version, stores }
    } catch (error) {
      // schema 正在升级/连接刚关闭时事务可能失效，下一次事务完成或 flush 再写快照
      this.logger?.debug?.('skip crypto store snapshot: %s', (error as Error)?.message ?? error)
      return undefined
    }
  }
  private async dumpNow(): Promise<void> {
    const databases: IndexedDbSnapshot['databases'] = []
    const seenNames = new Set<string>()
    for (const db of [...this.databases].reverse()) {
      if (this.closed.has(db) || seenNames.has(db.name)) continue
      const dumped = await this.dumpDatabase(db)
      if (dumped) {
        seenNames.add(db.name)
        databases.push(dumped)
      }
    }
    databases.reverse()
    if (!databases.length) return

    const snapshot: IndexedDbSnapshot = { version: 1, databases }
    const buffer = serialize(snapshot)
    await mkdir(path.dirname(this.snapshotFile), { recursive: true })
    const temp = `${this.snapshotFile}.tmp`
    await writeFile(temp, buffer, { mode: 0o600 })
    await chmod(temp, 0o600).catch(() => {})
    await rename(temp, this.snapshotFile)
    await chmod(this.snapshotFile, 0o600).catch(() => {})
  }
}

function requestDone(request: any): Promise<void> {
  return new Promise((resolve, reject) => {
    if (request.readyState === 'done') {
      if (request.error) reject(request.error)
      else resolve()
      return
    }
    request.addEventListener('success', () => resolve())
    request.addEventListener('error', () => reject(request.error ?? new Error('IndexedDB request failed')))
  })
}

function transactionDone(tx: any): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.addEventListener('complete', () => resolve())
    tx.addEventListener('error', () => reject(tx.error ?? new Error('IndexedDB transaction failed')))
    tx.addEventListener('abort', () => reject(tx.error ?? new Error('IndexedDB transaction aborted')))
  })
}

export interface InitCryptoStoreOptions {
  dataDir: string
  logger?: LoggerLike
}

/** 初始化 Rust crypto（持久化 IndexedDB）。设备交叉签名验证需等首次 sync 后再调用 verifyPasswordDevice。 */
export async function initializeCryptoStore(
  client: {
    initRustCrypto(args?: { useIndexedDB?: boolean; cryptoDatabasePrefix?: string }): Promise<void>
  },
  options: InitCryptoStoreOptions,
): Promise<PersistentIndexedDB> {
  const snapshotFile = path.join(path.resolve(options.dataDir), 'crypto', 'store.bin')
  const runtime = await PersistentIndexedDB.create(snapshotFile, options.logger)
  try {
    await client.initRustCrypto({
      useIndexedDB: true,
      cryptoDatabasePrefix: 'adapter-matrix',
    })
  } finally {
    await runtime.flush()
  }
  return runtime
}

export interface InitPasswordCryptoOptions extends InitCryptoStoreOptions {
  recoveryKey: string
}

/** 组合入口：初始化 crypto 后立刻验证（用于不启动 sync 的离线流程/测试）。 */
export async function initializePasswordCrypto(
  client: {
    initRustCrypto(args?: { useIndexedDB?: boolean; cryptoDatabasePrefix?: string }): Promise<void>
  } & VerificationTarget,
  options: InitPasswordCryptoOptions,
): Promise<PersistentIndexedDB> {
  const runtime = await initializeCryptoStore(client, options)
  try {
    await verifyPasswordDevice(client, options)
  } finally {
    await runtime.flush()
  }
  return runtime
}
