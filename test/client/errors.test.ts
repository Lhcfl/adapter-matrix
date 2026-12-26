import assert from 'node:assert/strict'
import { MatrixError } from 'matrix-js-sdk'
import { describe, test } from 'vitest'

import { getRetryDelayMs, isRetryableError, retry } from '../../src/client/errors.ts'

describe('错误分类与重试', () => {
  test('429 / 5xx 可重试，4xx 协议错误不重试', () => {
    assert.equal(isRetryableError(new MatrixError({ errcode: 'M_LIMIT_EXCEEDED' }, 429)), true)
    assert.equal(isRetryableError(new MatrixError({ errcode: 'M_UNKNOWN' }, 503)), true)
    assert.equal(isRetryableError(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403)), false)
    assert.equal(isRetryableError(new Error('plain')), false)
  })

  test('429 优先使用 retry_after_ms，否则指数退避并封顶', () => {
    const limited = new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', error: 'slow down', retry_after_ms: 123 }, 429)
    assert.equal(getRetryDelayMs(limited, 0), 123)
    const server = new MatrixError({ errcode: 'M_UNKNOWN' }, 503)
    assert.equal(getRetryDelayMs(server, 0), 2000)
    assert.equal(getRetryDelayMs(server, 1), 4000)
    assert.equal(getRetryDelayMs(server, 5), 8000)
  })

  test('retry 重试可重试错误并复用调用结果', async () => {
    const delays: number[] = []
    let calls = 0
    const logs: string[] = []
    const result = await retry(
      'test',
      async () => {
        calls++
        if (calls === 1) {
          throw new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', error: 'slow down', retry_after_ms: 7 }, 429)
        }
        return 'ok'
      },
      {
        logger: { debug: (message: string) => logs.push(message) },
        sleep: async (ms) => {
          delays.push(ms)
        },
      },
    )
    assert.equal(result, 'ok')
    assert.equal(calls, 2)
    assert.deepEqual(delays, [7])
    assert.equal(logs.length, 1)
  })

  test('retry 不重试 403，并尊重 times 上限', async () => {
    let forbiddenCalls = 0
    await assert.rejects(
      retry('test', async () => {
        forbiddenCalls++
        throw new MatrixError({ errcode: 'M_FORBIDDEN', error: 'no' }, 403)
      }),
      (error: any) => error?.errcode === 'M_FORBIDDEN',
    )
    assert.equal(forbiddenCalls, 1)

    let serverCalls = 0
    await assert.rejects(
      retry(
        'test',
        async () => {
          serverCalls++
          throw new MatrixError({ errcode: 'M_UNKNOWN' }, 503)
        },
        { times: 2, sleep: async () => {} },
      ),
      (error: any) => error?.httpStatus === 503,
    )
    assert.equal(serverCalls, 3)
  })
})
