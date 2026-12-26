import { MatrixError } from 'matrix-js-sdk'

import type { CryptoCallbacksLike } from './bootstrap.ts'
import type { LoggerLike } from './logger.ts'
import type { Storage, StoredSession } from './storage.ts'

export interface RawAuthInput {
  accessToken?: string
  userId?: string
  password?: string
  recoveryKey?: string
  dataDir?: string
}

export interface AccessTokenAuth {
  mode: 'access-token'
  accessToken: string
  userId?: string
  dataDir?: string
}

export interface PasswordAuth {
  mode: 'password'
  userId: string
  password: string
  recoveryKey: string
  dataDir: string
}

export type ResolvedAuth = AccessTokenAuth | PasswordAuth

export interface AuthClientOptions {
  accessToken?: string
  userId?: string
  deviceId?: string
  cryptoCallbacks?: CryptoCallbacksLike
}

export interface WhoamiResponse {
  user_id: string
  device_id?: string
}

export interface LoginResponseLike {
  user_id: string
  access_token: string
  device_id?: string
}

export interface AuthClientLike {
  getUserId(): string | null
  getDeviceId(): string | null
  whoami(): Promise<WhoamiResponse>
  loginRequest?(data: any): Promise<LoginResponseLike>
  credentials?: { userId?: string | null }
  deviceId?: string | null
}

export interface AuthDeps<T extends AuthClientLike> {
  createClient: (options: AuthClientOptions) => T
  storage: Storage
  logger?: LoggerLike
  makeCryptoCallbacks?: (recoveryKey: string) => CryptoCallbacksLike
  deviceDisplayName?: string
}

export interface AuthResult<T extends AuthClientLike> {
  client: T
  userId: string
  deviceId?: string
  mode: ResolvedAuth['mode']
  reusedSession: boolean
  loggedIn: boolean
  session?: StoredSession
}

function present(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function resolveAuth(input: RawAuthInput): ResolvedAuth {
  const hasToken = present(input.accessToken)
  const hasPassword = present(input.password)
  const hasRecoveryKey = present(input.recoveryKey)

  if (hasToken) {
    if (hasPassword || hasRecoveryKey) {
      throw new Error('accessToken cannot be combined with password/recoveryKey')
    }
    const userId = present(input.userId) ? input.userId.trim() : undefined
    if (input.userId !== undefined && !userId) throw new Error('userId cannot be empty')
    return {
      mode: 'access-token',
      accessToken: input.accessToken!,
      ...(userId ? { userId } : {}),
      ...(present(input.dataDir) ? { dataDir: input.dataDir } : {}),
    }
  }

  if (hasPassword !== hasRecoveryKey) {
    throw new Error('password and recoveryKey must be provided together')
  }
  if (!hasPassword || !hasRecoveryKey) {
    throw new Error('either accessToken or userId + password + recoveryKey is required')
  }

  const userId = present(input.userId) ? input.userId.trim() : ''
  if (!userId) throw new Error('userId is required for password login')
  if (!userId.startsWith('@') || !userId.includes(':')) {
    throw new Error('userId must be a full Matrix user id like @name:server')
  }
  if (!present(input.dataDir)) {
    throw new Error('dataDir is required for password + recoveryKey login')
  }

  return {
    mode: 'password',
    userId,
    password: input.password!,
    recoveryKey: input.recoveryKey!,
    dataDir: input.dataDir,
  }
}

function applyIdentity(client: AuthClientLike, userId: string, deviceId?: string): void {
  if (client.credentials) client.credentials.userId = userId
  if (deviceId && client.deviceId !== undefined) client.deviceId = deviceId
}

export function isInvalidSessionError(error: unknown): boolean {
  if (!(error instanceof MatrixError)) return false
  if (error.errcode === 'M_UNKNOWN_TOKEN' || error.errcode === 'M_MISSING_TOKEN') return true
  return error.httpStatus === 401
}

/**
 * 根据凭证模式拿到一个可用的 Matrix 客户端：
 * - access token：直接用 token，whoami 取得/校验用户 id
 * - 密码 + 恢复密钥：优先复用 dataDir 里仍有效的会话，否则密码登录并立即持久化会话
 *
 * 密码、恢复密钥只存在于内存和传给 SDK 的回调里，不写 storage、不写日志。
 */
export async function authenticate<T extends AuthClientLike>(
  auth: ResolvedAuth,
  deps: AuthDeps<T>,
): Promise<AuthResult<T>> {
  if (auth.mode === 'access-token') {
    const client = deps.createClient({
      accessToken: auth.accessToken,
      ...(auth.userId ? { userId: auth.userId } : {}),
    })
    const info = await client.whoami()
    if (auth.userId && auth.userId !== info.user_id) {
      throw new Error(`accessToken belongs to ${info.user_id}, not configured userId ${auth.userId}`)
    }
    applyIdentity(client, info.user_id, info.device_id)
    return {
      client,
      userId: info.user_id,
      ...(info.device_id ? { deviceId: info.device_id } : {}),
      mode: 'access-token',
      reusedSession: false,
      loggedIn: false,
    }
  }

  const cryptoCallbacks = deps.makeCryptoCallbacks?.(auth.recoveryKey)
  const saved = await deps.storage.loadSession()
  let previousDeviceId: string | undefined

  if (saved && saved.userId === auth.userId) {
    previousDeviceId = saved.deviceId
    const client = deps.createClient({
      accessToken: saved.accessToken,
      userId: saved.userId,
      ...(saved.deviceId ? { deviceId: saved.deviceId } : {}),
      ...(cryptoCallbacks ? { cryptoCallbacks } : {}),
    })
    try {
      const info = await client.whoami()
      if (info.user_id === auth.userId) {
        applyIdentity(client, info.user_id, saved.deviceId ?? info.device_id)
        deps.logger?.debug?.('reusing saved Matrix session for %s', auth.userId)
        return {
          client,
          userId: auth.userId,
          ...((saved.deviceId ?? info.device_id) ? { deviceId: saved.deviceId ?? info.device_id } : {}),
          mode: 'password',
          reusedSession: true,
          loggedIn: false,
          session: saved,
        }
      }
      deps.logger?.debug?.('saved Matrix session belongs to another user, logging in again')
    } catch (error) {
      if (!isInvalidSessionError(error)) throw error
      deps.logger?.debug?.('saved Matrix session is invalid, logging in again')
    }
    await deps.storage.clearSession()
  } else if (saved) {
    await deps.storage.clearSession()
  }

  const loginClient = deps.createClient({})
  if (!loginClient.loginRequest) throw new Error('Matrix client does not support password login')
  const payload = {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user: auth.userId },
    password: auth.password,
    ...(previousDeviceId ? { device_id: previousDeviceId } : {}),
    initial_device_display_name: deps.deviceDisplayName ?? 'adapter-matrix',
  }
  const response = await loginClient.loginRequest(payload)
  if (!present(response.access_token) || !present(response.user_id)) {
    throw new Error('password login response did not include access_token/user_id')
  }
  const deviceId = response.device_id ?? previousDeviceId
  const client = deps.createClient({
    accessToken: response.access_token,
    userId: response.user_id,
    ...(deviceId ? { deviceId } : {}),
    ...(cryptoCallbacks ? { cryptoCallbacks } : {}),
  })
  applyIdentity(client, response.user_id, deviceId)
  const session: StoredSession = {
    accessToken: response.access_token,
    userId: response.user_id,
    ...(deviceId ? { deviceId } : {}),
  }
  await deps.storage.saveSession(session)
  deps.logger?.info?.('logged in to Matrix as %s (device %s)', response.user_id, deviceId ?? 'unknown')
  return {
    client,
    userId: response.user_id,
    ...(deviceId ? { deviceId } : {}),
    mode: 'password',
    reusedSession: false,
    loggedIn: true,
    session,
  }
}
