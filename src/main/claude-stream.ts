import type { TimelineItem } from '../shared/chat'
import { array, dict, string, type Dict } from './codex-rpc'
import { messageTime } from './message-time'

const MAX_TEXT = 16_000
const clipped = '\n[显示内容已截断]'
const clean = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
function clip(text: string) {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - clipped.length) + clipped : text
}
export const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)

// Never expose thinking, signatures, system frames, raw tool inputs or CLI diagnostics.
export class ClaudeMessages {
  readonly items: TimelineItem[] = []
  limited = false
  private serial = 0
  private turn = 0
  private readonly partial = new Map<number, TimelineItem>()
  private lastReply?: TimelineItem
  private readonly tools = new Map<string, TimelineItem>()
  private readonly toolResults = new WeakSet<TimelineItem>()

  get turnId() { return `claude-${this.turn}` }
  static display(text: string) { return clip(clean(text)) }

  private add(kind: TimelineItem['kind'], title: string, text: string, status = 'completed') {
    const item: TimelineItem = { turnId: this.turnId, id: String(++this.serial), kind, title, text: clip(clean(text)), status }
    this.items.push(item)
    if (this.items.length > 100) {
      const removed = this.items.shift()
      for (const [index, partial] of this.partial) if (partial === removed) this.partial.delete(index)
      for (const [id, tool] of this.tools) if (tool === removed) this.tools.delete(id)
      this.limited = true
    }
    return item
  }

  user(text: string, timestamp?: number, executionId?: string) {
    this.completePartials()
    this.lastReply = undefined
    this.turn++
    const item = this.add('user', '你', text)
    item.timestamp = timestamp
    item.executionId = executionId
  }

  private completePartials() {
    for (const item of this.partial.values()) item.status = 'completed'
    this.partial.clear()
  }

  private delta(index: number, text: string, timestamp?: number) {
    if (!text) return
    const item = this.partial.get(index)
    if (item) {
      if (!item.text.endsWith(clipped)) item.text = clip(item.text + clean(text))
    } else {
      this.lastReply = this.add('agent', 'Claude', text, 'inProgress')
      this.lastReply.timestamp = timestamp
      this.partial.set(index, this.lastReply)
    }
  }

  private text(text: string, timestamp: number | undefined) {
    if (!text) return
    const cleaned = clip(clean(text))
    // CLI can emit the final blocks separately, without their original indices.
    const match = [...this.partial].find(([, item]) => cleaned.startsWith(item.text))
    if (!match) {
      this.lastReply = this.add('agent', 'Claude', text)
      this.lastReply.timestamp = timestamp
      return
    }
    const [index, item] = match
    item.text = cleaned
    item.status = 'completed'
    this.partial.delete(index)
  }

  commandStatus(id: string, status: string, command?: string) {
    let tool = this.tools.get(id)
    if (!tool && command !== undefined) {
      tool = this.add('command', 'Bash', '', status)
      this.tools.set(id, tool)
    }
    if (!tool) return
    tool.kind = 'command'
    tool.status = status
    if (command) tool.command = { ...tool.command, line: ClaudeMessages.display(command) }
  }

  private block(block: Dict, history: boolean, result = {}) {
    if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      const id = string(block.id)
      if (!id || id.length > 256) return
      const name = clean(string(block.name).slice(0, 100)) || '工具调用'
      const bash = block.type === 'tool_use' && block.name === 'Bash'
      let tool = this.tools.get(id)
      if (!tool) {
        tool = this.add(bash ? 'command' : 'tool', name, bash ? '' : 'Claude 请求使用此工具。', history ? 'unknown' : 'inProgress')
        this.tools.set(id, tool)
        if (!bash && history) tool.status = 'completed'
      }
      const command = bash ? string(dict(block.input).command) : ''
      if (command && tool.kind === 'command' && !tool.command) tool.command = { line: ClaudeMessages.display(command) }
    }
    if (block.type === 'tool_result') {
      const tool = this.tools.get(string(block.tool_use_id))
      if (!tool || this.toolResults.has(tool)) return
      this.toolResults.add(tool)
      if (tool.status !== 'declined' && tool.status !== 'cancelled') tool.status = block.is_error ? 'failed' : 'completed'
      if (tool.kind === 'command') {
        const output = typeof block.content === 'string' ? block.content : array(block.content).map(dict)
          .filter(part => part.type === 'text').map(part => string(part.text)).join('\n')
        tool.text = ClaudeMessages.display(output)
        const exitCode = dict(result).exitCode
        if (tool.command && typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) tool.command.exitCode = exitCode
      } else tool.text = block.is_error ? '工具未完成。' : '工具已返回结果。'
    }
  }

  accept(frame: Dict, history = false) {
    const message = dict(frame.message)
    const timestamp = messageTime(frame.timestamp) ?? (history ? undefined : Date.now())
    if (frame.type === 'assistant' && !frame.error) {
      for (const value of array(message.content)) {
        const block = dict(value)
        if (block.type === 'text') this.text(string(block.text), timestamp)
        else this.block(block, history)
      }
    } else if (frame.type === 'user') {
      if (history && !frame.isMeta && typeof message.content === 'string') this.user(message.content, timestamp)
      const content = array(message.content)
      const oneResult = content.filter(value => dict(value).type === 'tool_result').length === 1
      for (const value of content) {
        const part = dict(value)
        if (history && !frame.isMeta && part.type === 'text') this.user(string(part.text), timestamp)
        if (part.type === 'tool_result') this.block(part, history, oneResult ? dict(frame.toolUseResult) : {})
      }
    } else if (frame.type === 'stream_event') {
      const event = dict(frame.event)
      const delta = dict(event.delta)
      const index = typeof event.index === 'number' ? event.index : 0
      if (event.type === 'message_start') this.completePartials()
      if (event.type === 'content_block_start') {
        const block = dict(event.content_block)
        if (block.type === 'text') this.delta(index, string(block.text), timestamp)
        else if (block.type === 'tool_use' || block.type === 'server_tool_use') this.block(block, history)
      }
      if (event.type === 'content_block_delta' && delta.type === 'text_delta') this.delta(index, string(delta.text), timestamp)
    } else if (frame.type === 'result' && !frame.is_error && frame.subtype === 'success') {
      const final = string(frame.result)
      // CLI normally repeats the last completed assistant message here.
      if (final && !this.lastReply) this.text(final, timestamp)
    }
  }

  finish(success: boolean) {
    for (const item of this.items) {
      if (item.status === 'waitingApproval') item.status = 'cancelled'
      if (item.status === 'inProgress') item.status = item.kind === 'command' ? 'unknown' : success ? 'completed' : 'failed'
    }
    this.partial.clear()
    this.tools.clear()
  }
}

// Enforce the bound before decoding, including when one UTF-8 character spans chunks.
export class ClaudeLines {
  private parts: Buffer[] = []
  private size = 0
  constructor(private readonly onFrame: (frame: Dict) => void) {}

  push(chunk: Buffer) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end < 0 ? chunk.length : end)
      this.size += part.length
      if (this.size > 8 * 1024 * 1024) throw new Error('Claude 输出行过长。')
      this.parts.push(part)
      if (end < 0) return
      this.flush()
      start = end + 1
    }
  }

  flush() {
    const line = Buffer.concat(this.parts, this.size).toString('utf8').trim()
    this.parts = []
    this.size = 0
    if (!line) return
    const frame = dict(JSON.parse(line))
    if (!string(frame.type)) throw new Error('Claude 输出格式不正确。')
    this.onFrame(frame)
  }
}
