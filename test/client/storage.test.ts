import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'vitest'

import { filterNameForUser, Storage } from '../../src/client/storage.ts'

const logger = { debug() {}, info() {}, warn() {}, error() {} }

describe('dataDir 持久化', () => {
  test('没有 dataDir 时退化为内存空状态', async () => {
    const storage = new Storage()
    assert.deepEqual(await storage.load(), {})
    assert.equal(await storage.loadSession(), undefined)
    await storage.saveSession({ accessToken: 't', userId: '@u:hs' })
    await storage.saveSyncState({ syncToken: 's' })
    assert.deepEqual(await storage.load(), {})
  })

  test('sync token / filter id 读写，保留旧文件未知字段与权限', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'adapter-matrix-storage-'))
    const file = path.join(dir, 'storage.json')
    await writeFile(file, JSON.stringify({ syncToken: 'OLD', filterId: 'F1', filter: { id: 'legacy' } }), 'utf8')

    const storage = new Storage(dir, logger)
    await storage.saveSyncState({ syncToken: 'NEW', filterId: 'F2' })
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.syncToken, 'NEW')
    assert.equal(saved.filterId, 'F2')
    assert.deepEqual(saved.filter, { id: 'legacy' })

    const mode = (await stat(file)).mode & 0o777
    assert.equal(mode, 0o600)
  })

  test('会话凭证保存/读取/清除，且不包含密码或恢复密钥', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'adapter-matrix-session-'))
    const storage = new Storage(dir, logger)
    await storage.saveSession({ accessToken: 'tok', userId: '@bot:hs', deviceId: 'DEV' })
    assert.deepEqual(await storage.loadSession(), { accessToken: 'tok', userId: '@bot:hs', deviceId: 'DEV' })

    const saved = JSON.parse(await readFile(path.join(dir, 'storage.json'), 'utf8'))
    assert.deepEqual(Object.keys(saved.session).sort(), ['accessToken', 'deviceId', 'userId'])
    assert.equal(JSON.stringify(saved).includes('password'), false)
    assert.equal(JSON.stringify(saved).includes('recoveryKey'), false)

    await storage.clearSession()
    assert.equal(await storage.loadSession(), undefined)
    const cleared = JSON.parse(await readFile(path.join(dir, 'storage.json'), 'utf8'))
    assert.equal('session' in cleared, false)
  })

  test('损坏的 JSON 不抛错，按空状态处理', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'adapter-matrix-bad-'))
    await writeFile(path.join(dir, 'storage.json'), '{bad', 'utf8')
    const warnings: string[] = []
    const storage = new Storage(dir, {
      ...logger,
      warn: (...args: any[]) => warnings.push(args.join(' ')),
    })
    assert.deepEqual(await storage.load(), {})
    assert.equal(warnings.length, 1)
  })

  test('crypto 存储路径由 dataDir 派生', () => {
    const storage = new Storage('/tmp/adapter-matrix-demo')
    assert.equal(storage.cryptoDir, path.resolve('/tmp/adapter-matrix-demo/crypto'))
    assert.equal(storage.cryptoSnapshotFile, path.resolve('/tmp/adapter-matrix-demo/crypto/store.bin'))
    assert.equal(filterNameForUser('@a:hs'), 'FILTER_SYNC_@a:hs')
  })
})
