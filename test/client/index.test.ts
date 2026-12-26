import { readFileSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { h, type Universal } from '@satorijs/core'
import { RoomEvent } from 'matrix-js-sdk'
import { encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api/recovery-key.js'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import type { MatrixEvent } from '../../src/client/events.ts'
import { MatrixClient, type MatrixClientOptions } from '../../src/client/index.ts'
import { buildFallbackQuote, buildQuotedMessage } from '../../src/translation/inbound.ts'
import { planMessage } from '../../src/translation/outbound.ts'

interface TestAccount {
  id: string
  token: string
  password?: string
  recoveryKey?: string
}

interface DeviceInfo {
  device_id: string
  display_name?: string
}

function loadTestAccount(): TestAccount | undefined {
  const file = process.env.MATRIX_TEST_ACCOUNT_FILE
  if (file) {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const id = raw.id ?? raw.userId ?? raw.user_id
    const token = raw.token ?? raw.accessToken ?? raw.access_token
    const password = raw.password
    const recoveryKey = raw.recoveryKey ?? raw.recovery_key
    if (typeof id !== 'string' || typeof token !== 'string') return undefined
    return {
      id,
      token,
      ...(typeof password === 'string' ? { password } : {}),
      ...(typeof recoveryKey === 'string' ? { recoveryKey } : {}),
    }
  }
  const id = process.env.MATRIX_TEST_USER_ID
  const token = process.env.MATRIX_TEST_ACCESS_TOKEN
  if (!id || !token) return undefined
  const password = process.env.MATRIX_TEST_PASSWORD
  const recoveryKey = process.env.MATRIX_TEST_RECOVERY_KEY
  return {
    id,
    token,
    ...(password ? { password } : {}),
    ...(recoveryKey ? { recoveryKey } : {}),
  }
}

const account = loadTestAccount()
const hasPasswordCredentials = Boolean(account?.password && account?.recoveryKey)
const describeIntegration = account ? describe : describe.skip
const describePassword = account && hasPasswordCredentials ? describe : describe.skip
const noConfiguredReason =
  '需要 MATRIX_TEST_ACCOUNT_FILE（包含 id/token/password/recoveryKey），或 MATRIX_TEST_USER_ID + MATRIX_TEST_ACCESS_TOKEN'

const testLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

describeIntegration('真实 homeserver 端到端', () => {
  let baseUrl = ''
  let baselineDeviceIds = new Set<string>()
  const tempDirs: string[] = []
  const tempRooms = new Set<string>()
  const createdDeviceIds = new Set<string>()
  const activeServices = new Set<MatrixClient>()

  async function rawFetch(
    method: string,
    endpoint: string,
    body: unknown | undefined,
    token = account!.token,
  ): Promise<Response> {
    return fetch(`${baseUrl}/_matrix/client/v3${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    })
  }

  async function api<T = Record<string, unknown>>(
    method: string,
    endpoint: string,
    body?: unknown,
    token = account!.token,
  ): Promise<T> {
    const response = await rawFetch(method, endpoint, body, token)
    const text = await response.text()
    let data: Record<string, unknown> = {}
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    } catch {
      data = { text }
    }
    if (!response.ok) {
      throw new Error(
        `HTTP ${response.status} ${method} ${endpoint}: ${String(data.errcode ?? '')} ${String(data.error ?? '')}`,
      )
    }
    return data as T
  }

  async function listDevices(): Promise<DeviceInfo[]> {
    const response = await api<{ devices?: DeviceInfo[] }>('GET', '/devices')
    return response.devices ?? []
  }

  async function deleteDevice(deviceId: string): Promise<void> {
    let response = await rawFetch('DELETE', `/devices/${encodeURIComponent(deviceId)}`, undefined)
    if (response.status === 401) {
      const challenge = (await response.json()) as { session?: string }
      response = await rawFetch('DELETE', `/devices/${encodeURIComponent(deviceId)}`, {
        auth: {
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: account!.id },
          password: account!.password,
          session: challenge.session,
        },
      })
    }
    if (!response.ok) throw new Error(`删除测试设备 ${deviceId} 失败: HTTP ${response.status}`)
  }

  async function createTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  async function createService(auth: MatrixClientOptions['auth']): Promise<MatrixClient> {
    const service = await MatrixClient.create({
      homeserverUrl: baseUrl,
      auth,
      logger: testLogger,
    })
    activeServices.add(service)
    return service
  }

  async function stopService(service: MatrixService): Promise<void> {
    activeServices.delete(service)
    await service.stop()
  }

  async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await predicate()) return true
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return false
  }

  async function getPowerLevel(service: MatrixClient, roomId: string, userId: string): Promise<number> {
    const levels = await service.room(roomId).powerLevels()
    return levels.users?.[userId] ?? levels.users_default ?? 0
  }

  async function getMessageViaService(
    service: MatrixClient,
    roomId: string,
    eventId: string,
  ): Promise<Universal.Message> {
    const event = await service.fetchEvent(roomId, eventId)
    if (event.type !== 'm.room.message') throw new Error(`unsupported event: ${event.type}`)
    const member = await service
      .room(roomId)
      .member(event.sender)
      .catch(() => undefined)
    const message = buildQuotedMessage(event, {
      mediaUrl: (mxc) => service.mediaUrl(mxc),
      ...(member ? { member } : {}),
    })
    if (!message) throw new Error('unsupported message content')
    const content = event.content
    if (content?.['m.relates_to']?.['m.in_reply_to']?.event_id) {
      const lookup = await service.lookupQuote(roomId, content)
      if (lookup?.event) {
        const quotedMember = await service
          .room(roomId)
          .member(lookup.event.sender)
          .catch(() => undefined)
        message.quote =
          buildQuotedMessage(lookup.event, {
            mediaUrl: (mxc) => service.mediaUrl(mxc),
            ...(quotedMember ? { member: quotedMember } : {}),
          }) ?? buildFallbackQuote(lookup.eventId, lookup.fallbackUserId)
      } else if (lookup) {
        message.quote = buildFallbackQuote(lookup.eventId, lookup.fallbackUserId)
      }
    }
    return message
  }

  beforeAll(async () => {
    expect(account, noConfiguredReason).toBeDefined()
    const domain = account!.id.slice(account!.id.indexOf(':') + 1)
    baseUrl = (process.env.MATRIX_TEST_HOMESERVER ?? `https://${domain}`).replace(/\/+$/, '')
    try {
      const response = await fetch(`${baseUrl}/.well-known/matrix/client`, { signal: AbortSignal.timeout(5_000) })
      if (response.ok) {
        const wellKnown = (await response.json()) as { 'm.homeserver'?: { base_url?: string } }
        if (wellKnown['m.homeserver']?.base_url) {
          baseUrl = wellKnown['m.homeserver'].base_url.replace(/\/+$/, '')
        }
      }
    } catch {
      // 没有 well-known 时使用域名的 https 地址
    }
    baselineDeviceIds = new Set((await listDevices()).map((device) => device.device_id))
    expect(baselineDeviceIds.size).toBeGreaterThan(0)
  })

  afterAll(async () => {
    const cleanupErrors: string[] = []
    for (const service of [...activeServices]) {
      try {
        await stopService(service)
      } catch (error) {
        cleanupErrors.push(`停止服务失败: ${(error as Error)?.message ?? error}`)
      }
    }
    for (const roomId of tempRooms) {
      try {
        await api('POST', `/rooms/${encodeURIComponent(roomId)}/leave`, {})
        await api('POST', `/rooms/${encodeURIComponent(roomId)}/forget`, {})
      } catch (error) {
        cleanupErrors.push(`清理临时房间 ${roomId} 失败: ${(error as Error)?.message ?? error}`)
      }
    }
    if (account) {
      try {
        const currentDevices = await listDevices()
        const toDelete = currentDevices.filter(
          (device) =>
            !baselineDeviceIds.has(device.device_id) &&
            (createdDeviceIds.has(device.device_id) || device.display_name === 'adapter-matrix'),
        )
        for (const device of toDelete) {
          try {
            await deleteDevice(device.device_id)
            createdDeviceIds.delete(device.device_id)
          } catch (error) {
            cleanupErrors.push(`清理测试设备 ${device.device_id} 失败: ${(error as Error)?.message ?? error}`)
          }
        }
        const finalDeviceIds = new Set((await listDevices()).map((device) => device.device_id))
        for (const id of baselineDeviceIds) {
          if (!finalDeviceIds.has(id)) cleanupErrors.push(`基线设备 ${id} 丢失`)
        }
        if (finalDeviceIds.size !== baselineDeviceIds.size) {
          cleanupErrors.push('清理后仍有测试创建的设备残留')
        }
      } catch (error) {
        cleanupErrors.push(`设备清理检查失败: ${(error as Error)?.message ?? error}`)
      }
    }
    for (const dir of tempDirs) {
      try {
        await rm(dir, { recursive: true, force: true })
      } catch (error) {
        cleanupErrors.push(`删除临时目录失败: ${(error as Error)?.message ?? error}`)
      }
    }
    expect(cleanupErrors).toEqual([])
  })

  describe('access token 模式', () => {
    let dir: string
    let service: MatrixClient | undefined
    let roomId: string
    const sentEventIds: string[] = []
    const receivedTimelineIds = new Set<string>()
    const stateEvents: { roomId: string; event: MatrixEvent<any>; live: boolean }[] = []
    let msg1 = ''
    let replyId = ''
    let editId = ''
    let mediaId = ''
    let extraId = ''

    beforeAll(async () => {
      dir = await createTempDir('adapter-matrix-e2e-token-')
      service = await createService({ accessToken: account!.token, userId: account!.id, dataDir: dir })
      await service.start({
        onTimeline: (_eventRoomId, event) => {
          receivedTimelineIds.add(event.event_id)
        },
        onState: (eventRoomId, event, live) => {
          stateEvents.push({ roomId: eventRoomId, event, live })
        },
      })
      await service.sync.waitForSync(30_000)
      const created = await api<{ room_id: string }>('POST', '/createRoom', {
        name: 'adapter-matrix e2e temp',
        preset: 'private_chat',
      })
      roomId = created.room_id
      tempRooms.add(roomId)
    })

    afterAll(async () => {
      if (service) await stopService(service).catch(() => {})
    })

    test('登录成功、首次 sync 完成，且没有新增设备', async () => {
      expect(service!.userId).toBe(account!.id)
      const devices = await listDevices()
      expect(devices.length).toBe(baselineDeviceIds.size)
      expect(new Set(devices.map((device) => device.device_id))).toEqual(baselineDeviceIds)
    })

    test('房间目录：快照、成员、权限、已加入房间', async () => {
      const snapshot = await service!.room(roomId).snapshot()
      expect(snapshot.name).toBe('adapter-matrix e2e temp')
      expect(snapshot.isSpace).toBe(false)
      expect(service!.room(roomId).isDirect()).toBe(false)
      const members = await service!.room(roomId).members()
      expect(members.some((member) => member.userId === account!.id && member.membership === 'join')).toBe(true)
      const rawPowerLevels = await service!.client.getStateEvent(roomId, 'm.room.power_levels', '')
      const expectedLevel = rawPowerLevels.users?.[account!.id] ?? rawPowerLevels.users_default ?? 0
      expect(await getPowerLevel(service!, roomId, account!.id)).toBe(expectedLevel)
      expect(await service!.joinedRooms()).toContain(roomId)
    })

    test('富文本、提及、回复引用、编辑、表情回应、撤回', async () => {
      const richPlan = planMessage([
        h('b', ['e2e bold']),
        ' ',
        h('at', { id: account!.id, name: 'self' }),
        ' ',
        h('a', { href: 'https://example.org' }, ['link']),
      ])
      const richResult = await service!.sender.sendEvents(roomId, richPlan)
      expect(richResult.errors).toEqual([])
      expect(richResult.ids).toHaveLength(1)
      msg1 = richResult.ids[0]!
      sentEventIds.push(msg1)
      const raw1 = await service!.fetchEvent(roomId, msg1)
      expect(raw1.sender).toBe(account!.id)
      expect(raw1.content.body).toContain('e2e bold')
      expect(raw1.content.formatted_body).toContain('<b>e2e bold</b>')
      expect(raw1.content.formatted_body).toContain('https://matrix.to/#/')
      expect(raw1.content['m.mentions']?.user_ids).toContain(account!.id)
      expect((await getMessageViaService(service!, roomId, msg1)).content).toContain('e2e bold')

      const replyResult = await service!.sender.sendEvents(
        roomId,
        planMessage([h('quote', { id: msg1 }), 'reply text']),
      )
      expect(replyResult.errors).toEqual([])
      replyId = replyResult.ids[0]!
      sentEventIds.push(replyId)
      const rawReply = await service!.fetchEvent(roomId, replyId)
      expect(rawReply.content.body).toBe('reply text')
      expect(rawReply.content['m.relates_to']?.['m.in_reply_to']?.event_id).toBe(msg1)
      const gotReply = await getMessageViaService(service!, roomId, replyId)
      expect(gotReply.quote?.id).toBe(msg1)
      expect(gotReply.quote?.content).toContain('e2e bold')

      const editResult = await service!.sender.sendEvents(
        roomId,
        planMessage([h('i', ['edited text'])], { editOf: msg1 }),
      )
      expect(editResult.errors).toEqual([])
      editId = editResult.ids[0]!
      sentEventIds.push(editId)
      const rawEdit = await service!.fetchEvent(roomId, editId)
      expect(rawEdit.content['m.relates_to']).toEqual({ rel_type: 'm.replace', event_id: msg1 })
      expect(rawEdit.content['m.new_content']?.body).toBe('*edited text*')
      expect(rawEdit.content.body?.startsWith('* ')).toBe(true)

      const reactionId = await service!.sender.react(roomId, msg1, '👍')
      const relationsBefore = await service!.client.relations(roomId, msg1, 'm.annotation', 'm.reaction')
      expect(relationsBefore.events.some((event) => event.getId() === reactionId)).toBe(true)
      await service!.sender.unreact(roomId, msg1, '👍')
      const reactionRedacted = await waitFor(async () => {
        try {
          const raw = await service!.fetchEvent(roomId, reactionId)
          return Boolean(raw.unsigned?.redacted_because) || !raw.content?.['m.relates_to']
        } catch {
          return false
        }
      })
      expect(reactionRedacted).toBe(true)

      const extraResult = await service!.sender.sendEvents(roomId, planMessage(['to be deleted']))
      expect(extraResult.errors).toEqual([])
      extraId = extraResult.ids[0]!
      sentEventIds.push(extraId)
      await service!.sender.redact(roomId, extraId, 'e2e delete')
      const extraDeleted = await waitFor(async () => {
        try {
          const raw = await service!.fetchEvent(roomId, extraId)
          return Boolean(raw.unsigned?.redacted_because) || !raw.content?.body
        } catch {
          return false
        }
      })
      expect(extraDeleted).toBe(true)
    })

    test('媒体上传、发送、authenticated media 下载与解码', async () => {
      const png = Uint8Array.from(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        ),
      )
      const mxc = await service!.upload(png, 'image/png', 'e2e.png')
      expect(mxc.startsWith('mxc://')).toBe(true)
      const downloaded = await service!.download(mxc)
      expect(Buffer.from(downloaded.data).equals(Buffer.from(png))).toBe(true)
      expect(downloaded.type.startsWith('image/png')).toBe(true)
      const mediaResult = await service!.sender.sendEvents(roomId, [
        {
          content: { msgtype: 'm.image' },
          media: { data: png, type: 'image/png', filename: 'e2e.png', msgtype: 'm.image' },
        },
      ])
      expect(mediaResult.errors).toEqual([])
      mediaId = mediaResult.ids[0]!
      sentEventIds.push(mediaId)
      const rawMedia = await service!.fetchEvent(roomId, mediaId)
      expect(rawMedia.content.msgtype).toBe('m.image')
      expect(rawMedia.content.url?.startsWith('mxc://')).toBe(true)
      expect((await getMessageViaService(service!, roomId, mediaId)).content).toContain('<img')
    })

    test('状态事件同步更新房间缓存，MSC4391 状态事件可写可读', async () => {
      const topic = `e2e topic ${Date.now()}`
      const response = await rawFetch('PUT', `/rooms/${encodeURIComponent(roomId)}/state/m.room.topic/`, { topic })
      expect(response.ok).toBe(true)
      const _topicUpdated = await waitFor(async () => (await service!.room(roomId).snapshot()).topic === topic)
      expect(topicUpdated).toBe(true)
      expect(
        stateEvents.some((entry) => entry.roomId === roomId && entry.event.type === 'm.room.topic' && entry.live),
      ).toBe(true)

      const commandStateKey = `e2e-${Date.now()}`
      await service!.sendStateEvent(roomId, 'org.matrix.msc4391.command_description', commandStateKey, {
        command: 'e2e',
        description: { 'm.text': [{ body: 'e2e test' }] },
      })
      const commandState = await service!.client.getStateEvent(
        roomId,
        'org.matrix.msc4391.command_description',
        commandStateKey,
      )
      expect(commandState.command).toBe('e2e')
    })

    test('重启复用 sync token，不重复派发旧事件且不新增设备', async () => {
      // 自己发的消息 SDK 只发本地 echo Timeline，远端 echo 通过 LocalEchoUpdated 更新；
      // 等 marker 的远端 echo 到达，说明 sync 已经推进到它之后，此时再落盘 token 并重启。
      const markerBody = `sync marker ${Date.now()}`
      let localEchoListener: ((event: any) => void) | undefined
      const remoteEcho = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('超时等待自己的 marker 远端 echo')), 15_000)
        localEchoListener = (event: any) => {
          if (event.getRoomId() === roomId && event.getContent?.().body === markerBody) {
            clearTimeout(timer)
            resolve()
          }
        }
        service!.client.on(RoomEvent.LocalEchoUpdated, localEchoListener)
      })
      let markerId = ''
      try {
        const markerResult = await service!.sender.sendEvents(roomId, planMessage([markerBody]))
        expect(markerResult.errors).toEqual([])
        markerId = markerResult.ids[0]!
        sentEventIds.push(markerId)
        await remoteEcho
      } finally {
        if (localEchoListener) service!.client.off(RoomEvent.LocalEchoUpdated, localEchoListener)
      }
      const tokenPersisted = await waitFor(async () => {
        const stored = await service!.storage.load()
        return stored.syncToken === service!.client.store.getSyncToken()
      }, 5_000)
      expect(tokenPersisted).toBe(true)
      await stopService(service!)
      service = undefined

      const replayIds = new Set<string>()
      const restarted = await createService({ accessToken: account!.token, userId: account!.id, dataDir: dir })
      service = restarted
      await restarted.start({
        onTimeline: (_roomId, event) => {
          replayIds.add(event.event_id)
        },
      })
      await restarted.sync.waitForSync(30_000)
      await new Promise((resolve) => setTimeout(resolve, 1200))
      expect(sentEventIds.length).toBeGreaterThan(0)
      for (const eventId of sentEventIds) {
        expect(replayIds.has(eventId), `重启后重复派发了 ${eventId}`).toBe(false)
      }
      const devices = await listDevices()
      expect(new Set(devices.map((device) => device.device_id))).toEqual(baselineDeviceIds)
    })
  })

  describePassword('密码 + 恢复密钥模式', () => {
    let dir = ''
    let auth: MatrixClientOptions['auth'] | undefined
    let service: MatrixClient | undefined
    let passwordDeviceId = ''
    let deviceCountAfterLogin = 0

    afterAll(async () => {
      if (service) await stopService(service).catch(() => {})
    })

    test('首次登录：创建新设备、交叉签名验证通过（本地 + 服务端）', async () => {
      dir = await createTempDir('adapter-matrix-e2e-password-')
      auth = {
        userId: account!.id,
        password: account!.password!,
        recoveryKey: account!.recoveryKey!,
        dataDir: dir,
      }
      service = await createService(auth)
      try {
        await service.start({})
        expect(service.deviceId, '密码登录没有 deviceId').toBeTruthy()
        passwordDeviceId = service.deviceId!
        expect(baselineDeviceIds.has(passwordDeviceId)).toBe(false)
        createdDeviceIds.add(passwordDeviceId)
        await service.sync.waitForSync(30_000)

        const verification = await service.client
          .getCrypto()
          ?.getDeviceVerificationStatus(account!.id, passwordDeviceId)
        expect(verification?.signedByOwner).toBe(true)
        expect(verification?.crossSigningVerified).toBe(true)

        const keysResponse = await api<{
          self_signing_keys?: Record<string, { keys?: Record<string, string> }>
          device_keys?: Record<string, Record<string, { signatures?: Record<string, Record<string, string>> }>>
        }>('POST', '/keys/query', { device_keys: { [account!.id]: [] } })
        const selfSigning = keysResponse.self_signing_keys?.[account!.id]
        const ownDeviceKeys = keysResponse.device_keys?.[account!.id]?.[passwordDeviceId]
        expect(selfSigning, '服务端缺少 self_signing key').toBeDefined()
        expect(ownDeviceKeys, '服务端缺少新设备 keys').toBeDefined()
        const selfSigningKeyId = Object.keys(selfSigning?.keys ?? {})[0]
        const signatures = Object.keys(ownDeviceKeys?.signatures?.[account!.id] ?? {})
        expect(selfSigningKeyId).toBeTruthy()
        expect(signatures).toContain(selfSigningKeyId)

        const devices = await listDevices()
        const deviceEntry = devices.find((device) => device.device_id === passwordDeviceId)
        expect(deviceEntry?.display_name).toBe('adapter-matrix')
        deviceCountAfterLogin = devices.length
        expect(deviceCountAfterLogin).toBe(baselineDeviceIds.size + 1)

        const snapshotStat = await stat(path.join(dir, 'crypto', 'store.bin'))
        expect(snapshotStat.mode & 0o777).toBe(0o600)
        expect(snapshotStat.size).toBeGreaterThan(0)
      } finally {
        if (service) {
          await stopService(service).catch(() => {})
          service = undefined
        }
      }
    })

    test('重启复用同一会话/设备与已验证状态，不新增设备', async () => {
      expect(passwordDeviceId, '首次登录测试未成功').toBeTruthy()
      service = await createService(auth!)
      try {
        await service.start({})
        expect(service.deviceId).toBe(passwordDeviceId)
        const verification = await service.client
          .getCrypto()
          ?.getDeviceVerificationStatus(account!.id, passwordDeviceId)
        expect(verification?.signedByOwner).toBe(true)
        expect(verification?.crossSigningVerified).toBe(true)
        const devices = await listDevices()
        expect(devices.length).toBe(deviceCountAfterLogin)
      } finally {
        if (service) {
          await stopService(service).catch(() => {})
          service = undefined
        }
      }
    })

    test('错误恢复密钥启动失败，不创建新设备', async () => {
      expect(passwordDeviceId, '首次登录测试未成功').toBeTruthy()
      const wrongRecoveryKey = encodeRecoveryKey(new Uint8Array(32).fill(0x5a))
      expect(typeof wrongRecoveryKey).toBe('string')
      const wrongService = await createService({ ...auth!, recoveryKey: wrongRecoveryKey! })
      try {
        await expect(wrongService.start({})).rejects.toThrow(
          /invalid recovery key|unlock secret storage|recovery key|secret storage|device keys/i,
        )
        if (wrongService.deviceId && !baselineDeviceIds.has(wrongService.deviceId)) {
          createdDeviceIds.add(wrongService.deviceId)
        }
      } finally {
        await stopService(wrongService).catch(() => {})
      }
      const devices = await listDevices()
      expect(devices.length).toBe(deviceCountAfterLogin)
    })
  })
})
