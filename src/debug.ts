import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'

export interface RecordedMessage {
  ts: number
  dir: 'in' | 'out'
  roomId?: string
  eventId?: string
  type?: string
  sender?: string
  originServerTs?: number
  /** 解码后的会话摘要 */
  session?: {
    type?: string
    content?: string
    messageId?: string
    isDirect?: boolean
    quote?: { id?: string; userId?: string; content?: string }
    userId?: string
  }
  error?: string
  /** 原始事件，原样保留，排查时最有用 */
  raw?: unknown
}

/**
 * 把收到的消息以 JSONL 追加写入文件（一行一个事件）。
 * 只在显式开启调试时使用 —— 文件里有消息正文。
 */
export class MessageRecorder {
  readonly file: string
  private queue: Promise<void> = Promise.resolve()

  constructor(file: string) {
    this.file = path.resolve(file)
  }

  private async ensureDir() {
    await mkdir(path.dirname(this.file), { recursive: true })
  }

  record(entry: RecordedMessage): void {
    // 串行写入，避免并发 append 交错
    this.queue = this.queue
      .then(async () => {
        await this.ensureDir()
        await appendFile(this.file, JSON.stringify(entry) + '\n', 'utf8')
      })
      .catch(() => { /* 调试日志失败不能影响 bot */ })
  }
}
