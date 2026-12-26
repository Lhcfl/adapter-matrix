import { logger as sdkGlobalLogger } from 'matrix-js-sdk/lib/logger.js'

export interface LoggerLike {
  debug?(message: string, ...args: unknown[]): void
  info?(message: string, ...args: unknown[]): void
  warn?(message: string, ...args: unknown[]): void
  error?(message: string, ...args: unknown[]): void
}

export interface SdkLogger {
  trace(...args: unknown[]): void
  debug(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  getChild(namespace: string): SdkLogger
}

interface MutableSdkLogger {
  setLevel?: (level: string) => void
  getChild?: (namespace: string) => { setLevel?: (level: string) => void }
}

const SILENCER_KEY = Symbol.for('adapter-matrix.sdk-logger-silenced')

/**
 * matrix-js-sdk 的模块级 logger 默认把 DEBUG 打到 console，传入 client 的自定义 logger 盖不住它。
 * 把它压到 warn；它的 getChild 会把子 logger 重新设回 DEBUG，所以也要包一层。
 */
export function silenceSdkRootLogger(): void {
  const holder = globalThis as unknown as Record<symbol, boolean>
  if (holder[SILENCER_KEY]) return
  holder[SILENCER_KEY] = true

  const root = sdkGlobalLogger as unknown as MutableSdkLogger
  root.setLevel?.('warn')
  const createChild = root.getChild?.bind(root)
  if (createChild) {
    root.getChild = (namespace: string) => {
      const child = createChild(namespace)
      child.setLevel?.('warn')
      return child
    }
  }
}

silenceSdkRootLogger()

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? value.message
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const noop = (): void => {}

/** 把宿主 logger 适配成 matrix-js-sdk 的结构化 logger；默认不输出 HTTP 细节日志。 */
export function createSdkLogger(base?: LoggerLike): SdkLogger {
  const make = (scope: string): SdkLogger => {
    const prefix = scope ? `[matrix:${scope}] ` : '[matrix] '
    const write = (method: 'debug' | 'warn' | 'error', args: unknown[]): void => {
      const sink = base?.[method]
      if (!sink) return
      const text = prefix + args.map(formatLogArg).join(' ')
      if (method === 'warn') sink.call(base, '%s', text)
      else if (method === 'error') sink.call(base, '%s', text)
      else sink.call(base, '%s', text)
    }
    return {
      trace: noop,
      debug: (...args) => write('debug', args),
      info: (...args) => write('debug', args),
      warn: (...args) => write('warn', args),
      error: (...args) => write('error', args),
      getChild: (namespace) => make(scope ? `${scope}:${namespace}` : namespace),
    }
  }
  return make('')
}
