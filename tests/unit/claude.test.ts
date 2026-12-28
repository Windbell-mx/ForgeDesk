import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClaudeWorkspace } from '../../src/main/claude'
import { ClaudeLines, ClaudeMessages } from '../../src/main/claude-stream'
import { openDatabase } from '../../src/main/database'
import { SessionStore } from '../../src/main/session-store'

const sample = readFileSync('tests/fixtures/claude-stream.jsonl')
const nativeId = '353ed827-1d88-482f-932e-51d8eba0cd06'
const cli = { launcher: { executable: 'claude.exe', args: [], path: 'claude.exe' }, partial: true, effort: false }
const fakeChild = () => Object.assign(new EventEmitter(), {
  pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
})
let db: ReturnType<typeof openDatabase>
let store: SessionStore
let workspace: ClaudeWorkspace
let child: ReturnType<typeof fakeChild>
let cwd: string
const launch = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams)
const confirm = vi.fn(async () => true)
const state = () => workspace.snapshot()!

beforeEach(async () => {
  vi.clearAllMocks()
  db = openDatabase(':memory:')
  cwd = await realpath('.')
  child = fakeChild()
  store = new SessionStore(db, 'claude')
  workspace = new ClaudeWorkspace(store, confirm, async () => cli, launch)
  await workspace.create(async () => cwd)
})
afterEach(() => { workspace.stop(); db.close() })

it('keeps the selected directory on cancel and restores it when switching back to the session', async () => {
  const first = state().selectedId!
  await workspace.create(async () => undefined)
  expect(state().selectedId).toBe(first)
  const second = await realpath('tests')
  await workspace.create(async () => second)
  expect(workspace.selectedCwd).toBe(second)
  await workspace.resume(first)
  expect(workspace.selectedCwd).toBe(cwd)
})

it('decodes split UTF-8 and reconciles streamed text, tool results and final messages without leaking raw content', async () => {
  await workspace.send('hello & test')
  expect(child.stdin.read().toString()).toBe('hello & test')
  for (const byte of sample) child.stdout.write(Buffer.from([byte]))
  expect(state().items.map(i => i.text)).toEqual(['hello & test', '你好，世界', '工具已返回结果。', '任务完成'])
  expect(state().items.map(i => i.timestamp)).toEqual([expect.any(Number), expect.any(Number), undefined, expect.any(Number)])
  expect(JSON.stringify(state())).not.toContain('hidden')
  expect(state().approvals).toEqual([])
  expect(state().busy).toBe(true)
  child.emit('close', 0)
  expect(state().sessions[0]?.status).toBe('completed')
  expect(state().notices[0]).toContain('未获授权')
  expect(store.get(state().selectedId!)?.threadId).toBe(nativeId)
  expect(workspace.snapshot(state().revision)).toBeNull()
})

it('uses Claude history timestamps and never substitutes the time the conversation was opened', () => {
  const messages = new ClaudeMessages()
  messages.accept({ type: 'user', timestamp: '2026-12-28T08:02:03+08:00', message: { content: 'question' } }, true)
  messages.accept({ type: 'assistant', timestamp: '2026-12-28T00:03:00Z', message: { content: [{ type: 'text', text: 'reply' }] } }, true)
  messages.accept({ type: 'user', message: { content: [{ type: 'text', text: 'older format' }] } }, true)
  messages.accept({ type: 'assistant', timestamp: 'invalid', message: { content: [{ type: 'text', text: 'reply' }] } }, true)
  expect(messages.items.map(item => item.timestamp)).toEqual([
    Date.parse('2026-12-28T00:02:03Z'), Date.parse('2026-12-28T00:03:00Z'), undefined, undefined,
  ])
})

it.each(['combined', 'per-block'])('preserves text/tool/text order with %s assistant frames', mode => {
  const messages = new ClaudeMessages()
  const stream = (event: object) => messages.accept({ type: 'stream_event', event })
  const assistant = (...content: object[]) => messages.accept({ type: 'assistant', message: { content } })
  const first = { type: 'text', text: 'Before tool.' }
  const tool = { type: 'tool_use', name: 'Read', id: 'call_1' }
  const last = { type: 'text', text: 'After tool.' }
  const delta = (index: number, text: string) => stream({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })

  stream({ type: 'message_start' })
  delta(0, 'Before ')
  delta(0, 'tool.')
  if (mode === 'per-block') assistant(first)
  stream({ type: 'content_block_start', index: 1, content_block: tool })
  if (mode === 'per-block') assistant(tool)
  delta(2, 'After ')
  delta(2, 'tool.')
  expect(messages.items.map(item => item.kind)).toEqual(['agent', 'tool', 'agent'])
  if (mode === 'per-block') assistant(last)
  else assistant(first, tool, last)
  messages.accept({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tool.id }] } })
  messages.accept({ type: 'result', subtype: 'success', result: last.text })
  expect(messages.items.map(item => [item.text, item.status])).toEqual([
    [first.text, 'completed'], ['工具已返回结果。', 'completed'], [last.text, 'completed'],
  ])
})

it('resumes only the original native ID, isolates Codex and never retries a rejected resume', async () => {
  const codex = new SessionStore(db, 'codex')
  const other = codex.create(cwd, 'codex-thread')
  await expect(workspace.resume(other.id)).rejects.toThrow('未找到')
  expect(codex.get(state().selectedId!)).toBeUndefined()
  await workspace.send('first')
  child.stdout.write(sample)
  child.emit('close', 0)
  const local = state().selectedId!
  await workspace.create(async () => cwd)
  await workspace.resume(local)
  child = fakeChild()
  await workspace.send('follow up')
  expect(launch).toHaveBeenLastCalledWith(cli, cwd, nativeId, undefined)
  child.stdout.write('{"type":"result","is_error":true,"subtype":"error_during_execution","result":"hidden error"}')
  child.emit('close', 1)
  expect(state().sessions.find(s => s.id === local)?.status).toBe('failed')
  expect(JSON.stringify(state())).not.toContain('hidden error')
  expect(launch).toHaveBeenCalledTimes(2)
})

it('rejects incomplete or unsafe approval input and invalidates approvals on cancellation', async () => {
  workspace.stop()
  workspace = new ClaudeWorkspace(store, confirm, async () => ({ ...cli, hostApproval: true }), launch)
  await workspace.create(async () => cwd)
  await workspace.send('Approval fixture')
  const read = () => JSON.parse(child.stdin.read().toString())
  const frame = (value: object) => child.stdout.write(`${JSON.stringify(value)}\n`)
  const initial = read()
  expect(initial.request.subtype).toBe('initialize')
  frame({ type: 'control_response', response: { subtype: 'success', request_id: initial.request_id } })
  expect(read().message.content[0].text).toBe('Approval fixture')
  const ask = (id: string, input: object) => frame({ type: 'control_request', request_id: id,
    request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: `tool-${id}`, input } })
  ask('a', { command: 'echo hello', dangerouslyDisableSandbox: true })
  const unsafe = state().approvals[0]!
  expect(unsafe.canAccept).toBe(false)
  expect(() => workspace.decide(unsafe.token, 'accept')).toThrow('不能批准')
  expect(child.stdin.read()).toBeNull()
  frame({ type: 'control_cancel_request', request_id: 'a' })
  expect(() => workspace.decide(unsafe.token, 'decline')).toThrow('已失效')
  ask('b', { command: 'echo hello' })
  const pending = state().approvals[0]!
  expect(pending.canAccept).toBe(true)
  workspace.decide(pending.token, 'cancel')
  expect(child.kill).toHaveBeenCalledOnce()
  expect(child.stdin.read()).toBeNull()
  expect(state().approvals).toEqual([])
  expect(() => workspace.decide(pending.token, 'accept')).toThrow('已失效')
  child.emit('close', null)
  expect(state().items.at(-1)?.status).toBe('cancelled')
})

it('rejects cancelled directory trust and concurrent turns, and waits for process close on interrupt', async () => {
  confirm.mockResolvedValueOnce(false)
  await expect(workspace.send('cancel')).rejects.toThrow('已取消')
  expect(launch).not.toHaveBeenCalled()
  await workspace.send('start')
  await expect(workspace.send('duplicate')).rejects.toThrow('等待')
  workspace.interrupt()
  expect(child.kill).toHaveBeenCalledOnce()
  expect(state().canInterrupt).toBe(false)
  expect(state().busy).toBe(true)
  child.emit('close', null)
  expect(state().sessions[0]?.status).toBe('interrupted')
})

it.each(['not-json\n', '{"type":"system","subtype":"init","session_id":"../invalid"}\n', ''])('handles invalid or incomplete output without replay (%s)', async data => {
  await workspace.send('first')
  child.stdout.write(data)
  child.emit('close', 0)
  expect(state().sessions[0]?.status).toBe('unknown')
  expect(launch).toHaveBeenCalledOnce()
})

it('handles result-only versions, caps history and rejects oversized unterminated lines', () => {
  const messages = new ClaudeMessages()
  const lines = new ClaudeLines(frame => messages.accept(frame))
  for (let i = 0; i < 110; ++i) messages.user(String(i))
  lines.push(Buffer.from('{"type":"result","subtype":"success","result":"done"}'))
  lines.flush()
  expect(messages.items.at(-1)?.text).toBe('done')
  expect(messages.items).toHaveLength(100)
  expect(messages.limited).toBe(true)
  expect(() => lines.push(Buffer.alloc(8 * 1024 * 1024 + 1, 65))).toThrow('过长')
})

it('persists Claude result usage including cache reads for this turn', async () => {
  await workspace.send('test')
  child.stdout.write(JSON.stringify({ type: 'result', session_id: nativeId, subtype: 'success', result: 'OK',
    usage: { input_tokens: 5, output_tokens: 4, cache_read_input_tokens: 6 } }) + '\n')
  child.emit('close', 0)
  expect(state().turns[0]).toMatchObject({ tokens: 15, turnId: 'claude-1', status: 'completed' })
})

it('reuses CLI capabilities when switching sessions and invalidates on upgrade', async () => {
  const detect = vi.fn(async () => cli)
  workspace = new ClaudeWorkspace(store, confirm, detect, launch)
  await workspace.create(async () => cwd)
  const first = state().selectedId!
  await workspace.create(async () => cwd)
  await workspace.resume(first)
  expect(detect).toHaveBeenCalledTimes(1)
  workspace.disconnectForUpdate()
  await workspace.resume(first)
  expect(detect).toHaveBeenCalledTimes(2)
})
