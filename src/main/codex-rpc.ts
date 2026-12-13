import type { Readable, Writable } from 'node:stream'

export type RpcId = string | number
export type Dict = Record<string, unknown>
export const dict = (value: unknown): Dict =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Dict : {}
export const string = (value: unknown): string => typeof value === 'string' ? value : ''
export const array = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const has = (value: Dict, key: string) => Object.hasOwn(value, key)
export const validId = (value: unknown): value is RpcId =>
  (typeof value === 'string' && value.length > 0 && value.length <= 256) || Number.isSafeInteger(value)

export class RpcRejected extends Error {
  readonly missingRollout: boolean
  readonly unknownMethod: boolean
  constructor(error: Dict) {
    super('Codex 拒绝了请求。请检查 CLI 配置及所选目录。')
    this.missingRollout = error.code === -32600 && /^no rollout found for thread id \S+$/i.test(string(error.message))
    this.unknownMethod = error.code === -32601 || (error.code === -32600 && /unknown variant `windowsSandbox\/readiness`/.test(string(error.message)))
  }
}
export class RpcDisconnected extends Error {
  constructor() { super('Codex App Server 连接已断开。') }
}

interface Callbacks {
  notification: (method: string, params: Dict) => void
  request: (id: RpcId, method: string, params: Dict) => void
  closed: () => void
}
interface Pending {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const MAX_LINE = 8 * 1024 * 1024

// App Server v2 stdio is newline-delimited, without the JSON-RPC version member.
export class CodexRpc {
  private readonly pending = new Map<string, Pending>()
  private seq = 0
  private fragments: Buffer[] = []
  private size = 0
  private disconnected = false

  constructor(stdout: Readable, private readonly stdin: Writable, private readonly callbacks: Callbacks) {
    stdout.on('data', (chunk: Buffer) => this.receive(chunk))
    stdout.on('end', () => this.close())
    stdout.on('error', () => this.close())
    stdin.on('error', () => this.close())
  }

  get isOpen() { return !this.disconnected }

  request(method: string, params?: Dict, timeoutMs = 15_000): Promise<unknown> {
    if (!this.isOpen || this.pending.size >= 32) return Promise.reject(new RpcDisconnected())
    const id = `forgedesk-${++this.seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(), timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.write({ id, method, params })
    })
  }

  notify(method: string) { this.write({ method }) }
  reply(id: RpcId, result: Dict) { this.write({ id, result }) }
  unsupported(id: RpcId) { this.write({ id, error: { code: -32601, message: 'Unsupported client request' } }) }

  close() {
    if (!this.isOpen) return
    this.disconnected = true
    this.fragments = []
    this.size = 0
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new RpcDisconnected())
    }
    this.pending.clear()
    this.callbacks.closed()
  }

  private write(frame: Dict) {
    if (!this.isOpen) throw new RpcDisconnected()
    try {
      // Do not allow a broken or blocked peer to keep buffering client replies indefinitely.
      if (this.stdin.writableLength > MAX_LINE) throw new RpcDisconnected()
      this.stdin.write(`${JSON.stringify(frame)}\n`, (error) => { if (error) this.close() })
    } catch {
      this.close()
      throw new RpcDisconnected()
    }
  }

  private receive(chunk: Buffer) {
    try {
      let start = 0
      while (start < chunk.length && this.isOpen) {
        const newline = chunk.indexOf(10, start)
        const end = newline < 0 ? chunk.length : newline
        this.size += end - start
        if (this.size > MAX_LINE || this.fragments.length >= 8192) throw new RpcDisconnected()
        if (end > start) this.fragments.push(chunk.subarray(start, end))
        if (newline < 0) return
        const line = Buffer.concat(this.fragments, this.size).toString('utf8').trim()
        this.fragments = []
        this.size = 0
        if (line) this.dispatch(dict(JSON.parse(line)))
        start = end + 1
      }
    } catch {
      // Protocol frames can contain prompts, commands or credentials. Do not log them.
      this.close()
    }
  }

  private dispatch(frame: Dict) {
    const id = frame.id
    const method = string(frame.method)
    if (method && !has(frame, 'result') && !has(frame, 'error')) {
      if (!has(frame, 'id')) this.callbacks.notification(method, dict(frame.params))
      else if (validId(id)) this.callbacks.request(id, method, dict(frame.params))
      else throw new RpcDisconnected()
      return
    }
    if (!method && validId(id) && has(frame, 'result') !== has(frame, 'error')) {
      const pending = typeof id === 'string' ? this.pending.get(id) : undefined
      if (!pending) return
      this.pending.delete(id as string)
      clearTimeout(pending.timer)
      if (has(frame, 'error')) pending.reject(new RpcRejected(dict(frame.error)))
      else pending.resolve(frame.result)
      return
    }
    throw new RpcDisconnected()
  }
}
