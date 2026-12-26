import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MatrixError } from 'matrix-js-sdk'
import { describe, test } from 'vitest'

import {
  type AuthClientLike,
  type AuthClientOptions,
  authenticate,
  type LoginResponseLike,
  resolveAuth,
  type WhoamiResponse,
} from '../../src/client/auth.ts'
import { Storage } from '../../src/client/storage.ts'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

describe('凭证配置校验', () => {
  test('只允许 access token 或 密码+恢复密钥 二选一', () => {
    assert.deepEqual(resolveAuth({ accessToken: 'tok' }), { mode: 'access-token', accessToken: 'tok' })
    assert.deepEqual(resolveAuth({ accessToken: 'tok', userId: ' @u:hs ', dataDir: '/tmp/x' }), {
      mode: 'access-token',
      accessToken: 'tok',
      userId: '@u:hs',
      dataDir: '/tmp/x',
    })
    assert.deepEqual(resolveAuth({ userId: '@u:hs', password: 'pw', recoveryKey: 'rk', dataDir: '/tmp/x' }), {
      mode: 'password',
      userId: '@u:hs',
      password: 'pw',
      recoveryKey: 'rk',
      dataDir: '/tmp/x',
    })
  })

  test('非法组合直接报错', () => {
    assert.throws(() => resolveAuth({}), /either accessToken/)
    assert.throws(() => resolveAuth({ accessToken: 't', password: 'p' }), /cannot be combined/)
    assert.throws(() => resolveAuth({ accessToken: 't', recoveryKey: 'r' }), /cannot be combined/)
    assert.throws(() => resolveAuth({ userId: '@u:hs', password: 'p' }), /provided together/)
    assert.throws(() => resolveAuth({ userId: '@u:hs', recoveryKey: 'r' }), /provided together/)
    assert.throws(() => resolveAuth({ password: 'p', recoveryKey: 'r' }), /userId is required/)
    assert.throws(() => resolveAuth({ userId: 'u', password: 'p', recoveryKey: 'r' }), /full Matrix user id/)
    assert.throws(() => resolveAuth({ userId: '@u:hs', password: 'p', recoveryKey: 'r' }), /dataDir is required/)
  })
})

interface StubClient extends AuthClientLike {
  options: AuthClientOptions
  loginCalls: any[]
  whoamiCalls: number
}

function makeStubFactory(config: {
  whoami?: () => Promise<WhoamiResponse>
  login?: (data: any) => Promise<LoginResponseLike>
}) {
  const clients: StubClient[] = []
  const createClient = (options: AuthClientOptions): StubClient => {
    const client: StubClient = {
      options,
      loginCalls: [],
      whoamiCalls: 0,
      credentials: { userId: options.userId ?? null },
      deviceId: options.deviceId ?? null,
      getUserId() {
        return client.credentials?.userId ?? null
      },
      getDeviceId() {
        return client.deviceId ?? null
      },
      async whoami() {
        client.whoamiCalls++
        if (config.whoami) return config.whoami()
        return { user_id: options.userId ?? '@u:hs', device_id: options.deviceId ?? 'DEVICE' }
      },
      async loginRequest(data: any) {
        client.loginCalls.push(data)
        if (config.login) return config.login(data)
        return { user_id: '@u:hs', access_token: 'new-token', device_id: 'NEWDEV' }
      },
    }
    clients.push(client)
    return client
  }
  return { createClient, clients }
}

async function makeStorage() {
  const dir = await mkdtemp(path.join(tmpdir(), 'adapter-matrix-auth-'))
  return { dir, storage: new Storage(dir, logger) }
}

describe('access token 认证', () => {
  test('whoami 获取 userId/deviceId 并写入 credentials', async () => {
    const { storage } = await makeStorage()
    const factory = makeStubFactory({})
    const result = await authenticate(
      { mode: 'access-token', accessToken: 'tok' },
      { createClient: factory.createClient, storage, logger },
    )
    assert.equal(result.userId, '@u:hs')
    assert.equal(result.deviceId, 'DEVICE')
    assert.equal(result.mode, 'access-token')
    assert.equal(result.loggedIn, false)
    assert.equal(factory.clients.length, 1)
    assert.equal(factory.clients[0]!.options.accessToken, 'tok')
    assert.equal(factory.clients[0]!.getUserId(), '@u:hs')
    assert.equal(await storage.loadSession(), undefined)
  })

  test('token 所属用户与配置 userId 不一致时报错', async () => {
    const { storage } = await makeStorage()
    const factory = makeStubFactory({ whoami: async () => ({ user_id: '@other:hs' }) })
    await assert.rejects(
      authenticate(
        { mode: 'access-token', accessToken: 'tok', userId: '@u:hs' },
        { createClient: factory.createClient, storage, logger },
      ),
      /belongs to @other:hs/,
    )
  })
})

describe('密码 + 恢复密钥认证', () => {
  const passwordAuth = {
    mode: 'password' as const,
    userId: '@u:hs',
    password: 'secret-password',
    recoveryKey: 'secret-recovery-key',
    dataDir: '/tmp/adapter-matrix-test',
  }

  test('首次密码登录：保存会话、安装恢复密钥回调、不落盘密码/恢复密钥/不写日志', async () => {
    const { dir, storage } = await makeStorage()
    const factory = makeStubFactory({})
    const callbackSpy: string[] = []
    const logs: string[] = []
    const makeCryptoCallbacks = (recoveryKey: string) => {
      callbackSpy.push(recoveryKey)
      return { getSecretStorageKey: async () => null }
    }
    const result = await authenticate(
      { ...passwordAuth, dataDir: dir },
      {
        createClient: factory.createClient,
        storage,
        makeCryptoCallbacks,
        logger: {
          debug: (...args: any[]) => logs.push(args.join(' ')),
          info: (...args: any[]) => logs.push(args.join(' ')),
          warn: (...args: any[]) => logs.push(args.join(' ')),
          error: (...args: any[]) => logs.push(args.join(' ')),
        },
      },
    )

    assert.equal(result.userId, '@u:hs')
    assert.equal(result.deviceId, 'NEWDEV')
    assert.equal(result.loggedIn, true)
    assert.equal(result.reusedSession, false)
    assert.deepEqual(callbackSpy, ['secret-recovery-key'])

    assert.equal(factory.clients.length, 2)
    const [loginClient, authClient] = factory.clients
    assert.equal(loginClient!.options.accessToken, undefined)
    assert.equal(loginClient!.loginCalls.length, 1)
    assert.deepEqual(loginClient!.loginCalls[0], {
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: '@u:hs' },
      password: 'secret-password',
      initial_device_display_name: 'adapter-matrix',
    })
    assert.equal(authClient!.options.accessToken, 'new-token')
    assert.equal(authClient!.options.userId, '@u:hs')
    assert.equal(authClient!.options.deviceId, 'NEWDEV')
    assert.ok(authClient!.options.cryptoCallbacks)

    assert.deepEqual(await storage.loadSession(), {
      accessToken: 'new-token',
      userId: '@u:hs',
      deviceId: 'NEWDEV',
    })
    const raw = await readFile(path.join(dir, 'storage.json'), 'utf8')
    assert.equal(raw.includes('secret-password'), false)
    assert.equal(raw.includes('secret-recovery-key'), false)
    assert.equal(logs.join('\n').includes('secret-password'), false)
    assert.equal(logs.join('\n').includes('secret-recovery-key'), false)
  })

  test('复用仍然有效的会话，不重新登录', async () => {
    const { dir, storage } = await makeStorage()
    await storage.saveSession({ accessToken: 'old-token', userId: '@u:hs', deviceId: 'OLDDEV' })
    const factory = makeStubFactory({})
    const result = await authenticate(
      { ...passwordAuth, dataDir: dir },
      {
        createClient: factory.createClient,
        storage,
        logger,
        makeCryptoCallbacks: () => ({ getSecretStorageKey: async () => null }),
      },
    )
    assert.equal(result.reusedSession, true)
    assert.equal(result.loggedIn, false)
    assert.equal(result.deviceId, 'OLDDEV')
    assert.equal(factory.clients.length, 1)
    assert.equal(factory.clients[0]!.options.accessToken, 'old-token')
    assert.equal(factory.clients[0]!.options.deviceId, 'OLDDEV')
    assert.equal(factory.clients[0]!.whoamiCalls, 1)
    assert.equal(factory.clients[0]!.loginCalls.length, 0)
  })

  test('会话失效时清理并重登，登录请求沿用旧 device id', async () => {
    const { dir, storage } = await makeStorage()
    await storage.saveSession({ accessToken: 'dead-token', userId: '@u:hs', deviceId: 'OLDDEV' })
    let reusedAttempt = true
    const factory = makeStubFactory({
      whoami: async () => {
        if (reusedAttempt) {
          reusedAttempt = false
          throw new MatrixError({ errcode: 'M_UNKNOWN_TOKEN', error: 'dead' }, 401)
        }
        return { user_id: '@u:hs', device_id: 'OLDDEV' }
      },
      login: async (data) => {
        assert.equal(data.device_id, 'OLDDEV')
        return { user_id: '@u:hs', access_token: 'fresh-token', device_id: 'OLDDEV' }
      },
    })
    const result = await authenticate(
      { ...passwordAuth, dataDir: dir },
      { createClient: factory.createClient, storage, logger },
    )
    assert.equal(result.loggedIn, true)
    assert.equal(result.reusedSession, false)
    assert.equal(result.deviceId, 'OLDDEV')
    assert.deepEqual(await storage.loadSession(), {
      accessToken: 'fresh-token',
      userId: '@u:hs',
      deviceId: 'OLDDEV',
    })
    assert.equal(factory.clients.length, 3)
  })

  test('whoami 网络/服务端错误不会清空会话或触发重登', async () => {
    const { dir, storage } = await makeStorage()
    await storage.saveSession({ accessToken: 'tok', userId: '@u:hs', deviceId: 'DEV' })
    const factory = makeStubFactory({
      whoami: async () => {
        throw new MatrixError({ errcode: 'M_UNKNOWN', error: 'server down' }, 503)
      },
    })
    await assert.rejects(
      authenticate({ ...passwordAuth, dataDir: dir }, { createClient: factory.createClient, storage, logger }),
      (error: any) => error?.httpStatus === 503,
    )
    assert.equal(factory.clients.length, 1)
    assert.equal(factory.clients[0]!.loginCalls.length, 0)
    assert.deepEqual(await storage.loadSession(), { accessToken: 'tok', userId: '@u:hs', deviceId: 'DEV' })
  })

  test('已保存会话属于别的用户时清掉，不再沿用设备 id', async () => {
    const { dir, storage } = await makeStorage()
    await storage.saveSession({ accessToken: 'tok', userId: '@other:hs', deviceId: 'OTHERDEV' })
    let loginPayload: any
    const factory = makeStubFactory({
      login: async (data) => {
        loginPayload = data
        return { user_id: '@u:hs', access_token: 'fresh', device_id: 'NEWDEV' }
      },
    })
    await authenticate({ ...passwordAuth, dataDir: dir }, { createClient: factory.createClient, storage, logger })
    assert.equal('device_id' in loginPayload, false)
    assert.deepEqual(await storage.loadSession(), {
      accessToken: 'fresh',
      userId: '@u:hs',
      deviceId: 'NEWDEV',
    })
  })
})
