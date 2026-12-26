import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import { describe, test } from 'vitest'

import {
  type CrossSigningStatusLike,
  type CryptoLike,
  createRecoveryKeyCallbacks,
  type DeviceVerificationStatusLike,
  PersistentIndexedDB,
  VerificationError,
  type VerificationTarget,
  validateRecoveryKey,
  verifyPasswordDevice,
} from '../../src/client/verification.ts'

const validKeyBytes = new Uint8Array(32).fill(7)
const validRecoveryKey = encodeRecoveryKey(validKeyBytes)!

interface VerificationState {
  noCrypto: boolean
  defaultKeyId: string | null
  hasKey: boolean
  status: CrossSigningStatusLike
  master: string | undefined
  getMasterError?: Error
  bootstrapError?: Error
  crossSignError?: Error
  verification: DeviceVerificationStatusLike | null
  calls: {
    defaultKeyId: number
    hasKey: string[]
    secretGet: string[]
    bootstrap: { setupNewCrossSigning?: boolean }[]
    crossSign: string[]
    userDeviceInfo: { userIds: string[]; downloadUncached?: boolean }[]
    verificationStatus: { userId: string; deviceId: string }[]
  }
}

function makeVerificationTarget(overrides: Partial<VerificationState> = {}) {
  const state: VerificationState = {
    noCrypto: false,
    defaultKeyId: 'KEY_ID',
    hasKey: true,
    status: {
      privateKeysInSecretStorage: true,
      privateKeysCachedLocally: { masterKey: false, userSigningKey: false, selfSigningKey: false },
    },
    master: 'master-private-key',
    verification: { signedByOwner: true, crossSigningVerified: true },
    calls: {
      defaultKeyId: 0,
      hasKey: [],
      secretGet: [],
      bootstrap: [],
      crossSign: [],
      userDeviceInfo: [],
      verificationStatus: [],
    },
    ...overrides,
  }
  if (overrides.calls) state.calls = overrides.calls
  const crypto: CryptoLike = {
    async getCrossSigningStatus() {
      return state.status
    },
    async bootstrapCrossSigning(options) {
      if (state.bootstrapError) throw state.bootstrapError
      state.calls.bootstrap.push(options)
    },
    async crossSignDevice(deviceId) {
      if (state.crossSignError) throw state.crossSignError
      state.calls.crossSign.push(deviceId)
    },
    async getUserDeviceInfo(userIds, downloadUncached) {
      state.calls.userDeviceInfo.push({
        userIds: [...userIds],
        ...(downloadUncached !== undefined ? { downloadUncached } : {}),
      })
      return {}
    },
    async getDeviceVerificationStatus(userId, deviceId) {
      state.calls.verificationStatus.push({ userId, deviceId })
      return state.verification
    },
  }
  const target: VerificationTarget = {
    getUserId: () => '@u:hs',
    getDeviceId: () => 'DEV',
    getCrypto: () => (state.noCrypto ? undefined : crypto),
    secretStorage: {
      async getDefaultKeyId() {
        state.calls.defaultKeyId++
        return state.defaultKeyId
      },
      async hasKey(keyId) {
        state.calls.hasKey.push(keyId ?? '')
        return state.hasKey
      },
      async get(name) {
        state.calls.secretGet.push(name)
        if (state.getMasterError) throw state.getMasterError
        return name === 'm.cross_signing.master' ? state.master : undefined
      },
    },
  }
  return { target, state }
}

describe('恢复密钥解析', () => {
  test('恢复密钥解码并校验格式', () => {
    assert.deepEqual(validateRecoveryKey(validRecoveryKey), validKeyBytes)
    assert.throws(
      () => validateRecoveryKey('definitely-not-a-real-recovery-key'),
      (error: any) => error instanceof VerificationError && !error.message.includes('definitely'),
    )
  })

  test('secret storage 回调返回解码后的密钥，不把密钥写进错误信息', async () => {
    const callbacks = createRecoveryKeyCallbacks(validRecoveryKey)
    assert.equal(typeof callbacks.getSecretStorageKey, 'function')
    const result = await callbacks.getSecretStorageKey!(
      {
        keys: { KEY_ID: { algorithm: 'm.secret_storage.v1.aes-hmac-sha2' } },
      },
      'm.cross_signing.master',
    )
    assert.equal(result?.[0], 'KEY_ID')
    assert.deepEqual(Array.from(result![1]), Array.from(validKeyBytes))
    assert.equal(await callbacks.getSecretStorageKey!({ keys: {} }, 'x'), null)
  })
})

describe('密码登录后的设备交叉签名验证', () => {
  test('从 secret storage 导入交叉签名密钥、给当前设备签名并检查验证状态', async () => {
    const { target, state } = makeVerificationTarget()
    await verifyPasswordDevice(target, { recoveryKey: validRecoveryKey })
    assert.equal(state.calls.defaultKeyId, 1)
    assert.deepEqual(state.calls.hasKey, ['KEY_ID'])
    assert.deepEqual(state.calls.secretGet, ['m.cross_signing.master'])
    assert.deepEqual(state.calls.bootstrap, [{ setupNewCrossSigning: false }])
    assert.deepEqual(state.calls.crossSign, ['DEV'])
    assert.deepEqual(state.calls.userDeviceInfo, [{ userIds: ['@u:hs'], downloadUncached: true }])
    assert.deepEqual(state.calls.verificationStatus, [{ userId: '@u:hs', deviceId: 'DEV' }])
  })

  test('本地已有交叉签名私钥时不再 bootstrap，但仍给设备签名并检查状态', async () => {
    const { target, state } = makeVerificationTarget({
      status: {
        privateKeysInSecretStorage: true,
        privateKeysCachedLocally: { masterKey: true, userSigningKey: true, selfSigningKey: true },
      },
    })
    await verifyPasswordDevice(target, { recoveryKey: validRecoveryKey })
    assert.deepEqual(state.calls.bootstrap, [])
    assert.deepEqual(state.calls.crossSign, ['DEV'])
  })

  test('crypto 未初始化 / 缺少默认 secret storage key 都报错', async () => {
    const noCrypto = makeVerificationTarget({ noCrypto: true })
    await assert.rejects(
      verifyPasswordDevice(noCrypto.target, { recoveryKey: validRecoveryKey }),
      /crypto is not initialized/,
    )

    const noKey = makeVerificationTarget({ defaultKeyId: null })
    await assert.rejects(
      verifyPasswordDevice(noKey.target, { recoveryKey: validRecoveryKey }),
      /no default secret storage key/,
    )

    const keyUnavailable = makeVerificationTarget({ hasKey: false })
    await assert.rejects(
      verifyPasswordDevice(keyUnavailable.target, { recoveryKey: validRecoveryKey }),
      /is not available/,
    )
    assert.deepEqual(keyUnavailable.state.calls.bootstrap, [])
  })

  test('账号没有把交叉签名密钥存进 secret storage 时拒绝自动生成新密钥', async () => {
    const { target, state } = makeVerificationTarget({
      status: {
        privateKeysInSecretStorage: false,
        privateKeysCachedLocally: { masterKey: false, userSigningKey: false, selfSigningKey: false },
      },
    })
    await assert.rejects(
      verifyPasswordDevice(target, { recoveryKey: validRecoveryKey }),
      /does not have cross-signing keys/,
    )
    assert.deepEqual(state.calls.bootstrap, [])
    assert.deepEqual(state.calls.secretGet, [])
  })

  test('恢复密钥格式错误时在调用 SDK 前失败', async () => {
    const { target, state } = makeVerificationTarget()
    await assert.rejects(
      verifyPasswordDevice(target, { recoveryKey: 'not-a-key' }),
      (error: any) => error instanceof VerificationError && !error.message.includes('not-a-key'),
    )
    assert.equal(state.calls.defaultKeyId, 0)
  })

  test('恢复密钥无法解密 secret storage（错误恢复密钥）时明确失败', async () => {
    const { target, state } = makeVerificationTarget({ getMasterError: new Error('bad mac') })
    await assert.rejects(
      verifyPasswordDevice(target, { recoveryKey: validRecoveryKey }),
      (error: any) =>
        error instanceof VerificationError &&
        /failed to unlock secret storage/.test(error.message) &&
        Boolean(error.cause),
    )
    assert.deepEqual(state.calls.bootstrap, [])
    assert.deepEqual(state.calls.crossSign, [])
  })

  test('secret storage 缺少主密钥、导入失败、签名失败、验证状态不对都报错', async () => {
    const noMaster = makeVerificationTarget({ master: undefined })
    await assert.rejects(
      verifyPasswordDevice(noMaster.target, { recoveryKey: validRecoveryKey }),
      /master key is not stored/,
    )

    const bootstrapFail = makeVerificationTarget({ bootstrapError: new Error('import failed') })
    await assert.rejects(
      verifyPasswordDevice(bootstrapFail.target, { recoveryKey: validRecoveryKey }),
      /failed to import/,
    )

    const crossSignFail = makeVerificationTarget({ crossSignError: new Error('nope') })
    await assert.rejects(
      verifyPasswordDevice(crossSignFail.target, { recoveryKey: validRecoveryKey }),
      /failed to import/,
    )

    const notSigned = makeVerificationTarget({ verification: { signedByOwner: false, crossSigningVerified: false } })
    await assert.rejects(
      verifyPasswordDevice(notSigned.target, { recoveryKey: validRecoveryKey }),
      /not cross-signing verified/,
    )

    const unknownDevice = makeVerificationTarget({ verification: null })
    await assert.rejects(
      verifyPasswordDevice(unknownDevice.target, { recoveryKey: validRecoveryKey }),
      /not cross-signing verified/,
    )
  })
})

function requestResult<T = any>(request: any): Promise<T> {
  return new Promise((resolve, reject) => {
    if (request.readyState === 'done') {
      if (request.error) reject(request.error)
      else resolve(request.result)
      return
    }
    request.addEventListener('success', () => resolve(request.result))
    request.addEventListener('error', () => reject(request.error ?? new Error('request failed')))
  })
}

function txDone(tx: any): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.addEventListener('complete', () => resolve())
    tx.addEventListener('error', () => reject(tx.error))
    tx.addEventListener('abort', () => reject(tx.error))
  })
}

async function openDb(name: string, version: number, upgrade?: (db: any) => void): Promise<any> {
  const request = (globalThis as any).indexedDB.open(name, version)
  if (upgrade) {
    request.onupgradeneeded = (event: any) => upgrade(event.target.result)
  }
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result))
    request.addEventListener('error', () => reject(request.error))
  })
}

describe('PersistentIndexedDB（Node 下 Rust crypto 存储持久化）', () => {
  test('事务完成后落盘快照，新实例打开同一个库时自动回放数据', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'adapter-matrix-idb-'))
    const file = path.join(dir, 'crypto', 'store.bin')
    const logger = { debug() {}, info() {}, warn() {}, error() {} }

    const first = await PersistentIndexedDB.create(file, logger)
    const db1 = await openDb('crypto-test', 1, (db) => {
      db.createObjectStore('items')
    })
    const tx = db1.transaction(['items'], 'readwrite')
    const store = tx.objectStore('items')
    store.put('alpha', 'a')
    store.put({ nested: [1, 2, 3] }, 'b')
    await txDone(tx)
    await first.flush()
    db1.close()
    await first.flush()

    const snapshot = (await stat(file)).mode & 0o777
    assert.equal(snapshot, 0o600)
    assert.ok((await readFile(file)).byteLength > 0)

    const second = await PersistentIndexedDB.create(file, logger)
    const db2 = await openDb('crypto-test', 1, (db) => {
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items')
    })
    const readTx = db2.transaction(['items'], 'readonly')
    const readStore = readTx.objectStore('items')
    const keys = await requestResult<string[]>(readStore.getAllKeys())
    const values = await requestResult<any[]>(readStore.getAll())
    await txDone(readTx)
    assert.deepEqual(keys, ['a', 'b'])
    assert.deepEqual(values, ['alpha', { nested: [1, 2, 3] }])
    db2.close()
    await second.flush()
  })
})
