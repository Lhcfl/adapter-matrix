import { ConnectionError, HTTPError } from 'matrix-js-sdk'

import type { LoggerLike } from './logger.ts'

export interface RetryOptions {
  /** 总共重试次数（不含第一次请求） */
  times?: number
  logger?: LoggerLike
  sleep?: (ms: number) => Promise<void>
  baseDelayMs?: number
  maxDelayMs?: number
}

export function isRetryableError(error: unknown): boolean {
  if (error instanceof HTTPError) {
    if (error.isRateLimitError()) return true
    return (error.httpStatus ?? 0) >= 500
  }
  return error instanceof ConnectionError
}

export function getRetryDelayMs(error: unknown, attempt: number, baseDelayMs = 2000, maxDelayMs = 8000): number {
  if (error instanceof HTTPError) {
    try {
      const retryAfter = error.getRetryAfterMs()
      if (typeof retryAfter === 'number' && retryAfter >= 0) return retryAfter
    } catch {
      // 非法的 retry_after_ms 回落到指数退避
    }
  }
  return Math.min(baseDelayMs * 2 ** attempt, maxDelayMs)
}

function errorDetail(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { errcode?: string; message?: string; httpStatus?: number }
    return record.errcode ?? record.message ?? String(error)
  }
  return String(error)
}

/** Matrix 的 429 / 5xx / 网络错误统一退避重试；协议错误立即抛出。 */
export async function retry<T>(action: string, fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const times = options.times ?? 4
  const baseDelayMs = options.baseDelayMs ?? 2000
  const maxDelayMs = options.maxDelayMs ?? 8000
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (!isRetryableError(error) || attempt >= times) throw error
      const delay = getRetryDelayMs(error, attempt, baseDelayMs, maxDelayMs)
      options.logger?.debug?.(`${action}: ${errorDetail(error)}, retry in ${delay}ms`)
      await sleep(delay)
    }
  }
}
