import { createClient, type MatrixClient, MatrixScheduler, MemoryStore } from 'matrix-js-sdk'

import { createSdkLogger, type LoggerLike, silenceSdkRootLogger } from './logger.ts'

export interface CryptoCallbacksLike {
  getSecretStorageKey?: (
    options: { keys: Record<string, unknown> },
    name: string,
  ) => Promise<[string, Uint8Array] | null>
  cacheSecretStorageKey?: (keyId: string, keyInfo: Record<string, unknown>, key: Uint8Array) => void
}

export interface CreateSdkClientOptions {
  homeserverUrl: string
  accessToken?: string
  userId?: string
  deviceId?: string
  logger?: LoggerLike
  cryptoCallbacks?: CryptoCallbacksLike
}

export function normalizeHomeserverUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** MemoryStore 只有在拿到 localStorage 时才会启用 filterId 名称映射，这里给个内存实现。 */
interface LocalStorageShim {
  readonly length: number
  clear(): void
  getItem(key: string): string | null
  key(index: number): string | null
  removeItem(key: string): void
  setItem(key: string, value: string): void
}

function createLocalStorageShim(): LocalStorageShim {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value))
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size
    },
  }
}

export function createSdkClient(options: CreateSdkClientOptions): MatrixClient {
  silenceSdkRootLogger()
  return createClient({
    baseUrl: normalizeHomeserverUrl(options.homeserverUrl),
    ...(options.accessToken ? { accessToken: options.accessToken } : {}),
    ...(options.userId ? { userId: options.userId } : {}),
    ...(options.deviceId ? { deviceId: options.deviceId } : {}),
    store: new MemoryStore({ localStorage: createLocalStorageShim() as any }),
    // 重试统一由适配器传输层处理，关掉 SDK 自带的调度器，避免多层重试
    scheduler: new MatrixScheduler(
      () => -1,
      () => null,
    ),
    logger: createSdkLogger(options.logger),
    ...(options.cryptoCallbacks ? { cryptoCallbacks: options.cryptoCallbacks as any } : {}),
  })
}
