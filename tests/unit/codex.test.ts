import { EventEmitter } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodexWorkspace } from '../../src/main/codex'
import { dict, type Dict } from '../../src/main/codex-rpc'
import { SessionStore } from '../../src/main/session-store'
import { openDatabase } from '../../src/main/database'

let cwd: string
let db: ReturnType<typeof openDatabase>
let workspace: CodexWorkspace
let store: SessionStore
let connections: ReturnType<typeof peer>[]

function peer() {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const messages: Dict[] = []
  stdin.on('data', (chunk: Buffer) => messages.push(JSON.parse(chunk.toString())))
  const process = Object.assign(new EventEmitter(), { stdout, stdin, stderr: new PassThrough(),
    killed: false, exitCode: null, kill: vi.fn(() => true) }) as unknown as ChildProcessWithoutNullStreams
  const write = (frame: Dict) => stdout.write(`${JSON.stringify(frame)}\n`)
  const notice = (method: string, params: Dict) => write({ method, params })
  const reply = (id: unknown, result: unknown) => write({ id, result })
  const request = async (method: string) => vi.waitFor(() => {
    const index = messages.findIndex((frame) => frame.method === method)
    expect(index).toBeGreaterThanOrEqual(0)
    return messages.splice(index, 1)[0]!
  }, { interval: 5, timeout: 1000 })
  return { process, write, notice, reply, request, messages }
}

function makeWorkspace(windowsSandbox = false) {
  return new CodexWorkspace(store, '0.1.0', async () => {
    const connection = peer()
    connections.push(connection)
    return connection.process
  }, windowsSandbox)
}

beforeEach(async () => {
  cwd = await realpath('.')
  db = openDatabase(':memory:')
  store = new SessionStore(db, 'codex')
  connections = []
  workspace = makeWorkspace()
})
afterEach(() => { workspace.stop(); db.close() })

const thread = (id: string) => ({ id, cwd, status: { type: 'idle' }, historyMode: 'paginated' })
const turn = (id: string, status: string) => ({ id, status, items: [] })
const state = () => workspace.snapshot()!
const session = () => state().sessions[0]!

async function handshake() {
  const connection = await vi.waitFor(() => {
    expect(connections.at(-1)).toBeTruthy()
    return connections.at(-1)!
  }, { interval: 5, timeout: 1000 })
  const init = await connection.request('initialize')
  expect(dict(dict(init.params).clientInfo).name).toBe('forgedesk')
  connection.reply(init.id, { userAgent: 'synthetic fixture' })
  expect((await connection.request('initialized')).id).toBeUndefined()
  connection.reply((await connection.request('model/list')).id, { data: [] })
  return connection
}

async function open() {
  const creating = workspace.create(async () => cwd)
  const connection = await handshake()
  const start = await connection.request('thread/start')
  connection.reply(start.id, { thread: thread('thread-a') })
  await creating
  return connection
}

it('holds the draft before starting a turn and only configures the Windows sandbox on explicit request', async () => {
  workspace = makeWorkspace(true)
  const server = await open()
  const replyStatus = async (status: string) => {
    const request = await server.request('windowsSandbox/readiness')
    expect(request.params).toBeUndefined()
    server.reply(request.id, { status })
  }
  const blocked = expect(workspace.send('keep draft')).rejects.toThrow('本次消息未发送')
  await replyStatus('updateRequired')
  await blocked
  expect(state().execution).toBeNull()
  expect(state().sandbox).toBe('updateRequired')
  expect(server.messages).toEqual([])

  async function beginSetup() {
    await replyStatus('updateRequired')
    const request = await server.request('windowsSandbox/setupStart')
    expect(request.params).toEqual({ mode: 'elevated', cwd })
    return request.id
  }
  const cancelled = expect(workspace.configureSandbox()).rejects.toThrow('沙箱配置未完成')
  const first = await beginSetup()
  server.reply(first, { started: true })
  server.notice('windowsSandbox/setupCompleted', { mode: 'elevated', success: false })
  await cancelled

  const configured = workspace.configureSandbox()
  const second = await beginSetup()
  server.notice('windowsSandbox/setupCompleted', { mode: 'elevated', success: true })
  server.reply(second, { started: true })
  await replyStatus('ready')
  await expect(configured).resolves.toBe('ready')
  expect(state().connected).toBe(true)

  const sent = workspace.send('keep draft')
  await replyStatus('ready')
  const start = await server.request('turn/start')
  expect(dict(start.params).input).toEqual([{ type: 'text', text: 'keep draft', text_elements: [] }])
  server.reply(start.id, { turn: turn('turn-configured', 'completed') })
  await sent
})

it('continues to support Windows Codex versions without a readiness endpoint', async () => {
  workspace = makeWorkspace(true)
  const server = await open()
  const sent = workspace.send('legacy')
  const check = await server.request('windowsSandbox/readiness')
  server.write({ id: check.id, error: { code: -32601, message: 'Method not found' } })
  const start = await server.request('turn/start')
  server.reply(start.id, { turn: turn('turn-legacy', 'completed') })
  await sent
  expect(state().sandbox).toBe('unsupported')
})

it('streams messages and tools with correlation; a short turn may finish before its RPC response', async () => {
  const server = await open()
  const sending = workspace.send('只返回测试字样')
  const start = await server.request('turn/start')
  const context = { threadId: 'thread-a', turnId: 'turn-a' }
  expect(dict(start.params).input).toEqual([{ type: 'text', text: '只返回测试字样', text_elements: [] }])
  server.notice('turn/started', { threadId: 'thread-a', turn: turn('turn-a', 'inProgress') })
  server.notice('item/agentMessage/delta', { ...context, threadId: 'foreign', itemId: 'agent', delta: 'ignore' })
  server.notice('item/agentMessage/delta', { ...context, itemId: 'agent', delta: '你' })
  server.notice('item/started', { ...context, item: { type: 'agentMessage', id: 'agent', text: '' } })
  const first = state()
  expect(session().status).toBe('running')
  expect(first.items.map((item) => item.text)).toEqual(['只返回测试字样', '你'])
  expect(workspace.snapshot(first.revision)).toBeNull()
  server.notice('item/agentMessage/delta', { ...context, itemId: 'agent', delta: '好' })
  server.notice('item/commandExecution/outputDelta', { ...context, itemId: 'c', delta: 'he' })
  server.notice('item/started', { ...context, item: { type: 'commandExecution', id: 'c', command: 'echo hello', cwd, status: 'inProgress' } })
  server.notice('item/commandExecution/outputDelta', { ...context, itemId: 'c', delta: 'llo' })
  expect(state().items.find(item => item.kind === 'command')).toMatchObject({ command: { line: 'echo hello', cwd }, text: 'hello' })
  server.notice('item/completed', { ...context, item: { type: 'commandExecution', id: 'c', exitCode: 0, status: 'completed' } })
  server.notice('turn/diff/updated', { ...context, diff: '+synthetic' })
  server.notice('turn/completed', { threadId: 'thread-a', turn: turn('turn-a', 'completed') })
  server.reply(start.id, { turn: turn('turn-a', 'inProgress') })
  await sending
  expect(state().items.map((item) => [item.kind, item.text])).toEqual([['user', '只返回测试字样'], ['agent', '你好'], ['command', 'hello'], ['diff', '+synthetic']])
  expect(state().items.find(item => item.kind === 'command')?.command).toEqual({ line: 'echo hello', cwd, exitCode: 0 })
  expect(session().status).toBe('completed')
  expect(db.prepare('SELECT status, native_turn_id FROM executions').get()).toEqual({ status: 'completed', native_turn_id: 'turn-a' })

  const next = workspace.send('next')
  const second = await server.request('turn/start')
  server.notice('item/agentMessage/delta', { ...context, itemId: 'agent', delta: 'late' })
  server.reply(second.id, { turn: turn('turn-b', 'inProgress') })
  await next
  expect(session().status).toBe('running')
  expect(state().items.find(item => item.kind === 'agent')?.text).toBe('你好')
})

it('never approves automatically, validates scope and handles one-time approvals and interrupt acknowledgements', async () => {
  const server = await open()
  const sending = workspace.send('fixture')
  const start = await server.request('turn/start')
  const context = { threadId: 'thread-a', turnId: 'turn-a' }
  const ask = (id: number, extras: Dict) => server.write({ id, method: 'item/commandExecution/requestApproval',
    params: { ...context, itemId: `cmd-${id}`, cwd, command: 'echo hello', ...extras } })
  ask(7, {}) // Server request can be delivered before the response to turn/start.
  expect(state().approvals).toHaveLength(1)
  expect(server.messages).toEqual([])
  expect(session().status).toBe('waiting_approval')
  const first = state().approvals[0]!
  expect(state().items.find(item => item.id === first.itemId)?.status).toBe('waitingApproval')
  workspace.decide(first.token, 'accept')
  expect(state().items.find(item => item.id === first.itemId)?.status).toBe('starting')
  expect(() => workspace.decide(first.token, 'accept')).toThrow('已失效')
  ask(8, {})
  workspace.decide(state().approvals[0]!.token, 'decline')
  ask(9, { networkApprovalContext: { host: 'example.test' } })
  const network = state().approvals[0]!
  expect(() => workspace.decide(network.token, 'accept')).toThrow()
  workspace.decide(network.token, 'cancel')
  ask(10, { threadId: 'foreign' })
  server.write({ id: 'unknown', method: 'item/permissions/requestApproval', params: context })
  expect(server.messages).toEqual([
    { id: 7, result: { decision: 'accept' } }, { id: 8, result: { decision: 'decline' } },
    { id: 9, result: { decision: 'cancel' } }, { id: 10, result: { decision: 'decline' } },
    { id: 'unknown', error: { code: -32601, message: 'Unsupported client request' } },
  ])
  server.reply(start.id, { turn: turn('turn-a', 'inProgress') })
  await sending
  const interrupting = workspace.interrupt()
  const interrupt = await server.request('turn/interrupt')
  expect(interrupt.params).toEqual(context)
  server.reply(interrupt.id, {})
  await interrupting
  expect(session().status).toBe('running')
  expect(state().canInterrupt).toBe(false)
  server.notice('turn/completed', { threadId: 'thread-a', turn: turn('turn-a', 'interrupted') })
  expect(session().status).toBe('interrupted')
})

it('invalidates stale file approvals when the pending patch changes', async () => {
  const server = await open()
  const sending = workspace.send('fixture')
  const start = await server.request('turn/start')
  const context = { threadId: 'thread-a', turnId: 'turn-a', itemId: 'patch' }
  server.reply(start.id, { turn: turn('turn-a', 'inProgress') })
  await sending
  server.write({ id: 'file-1', method: 'item/fileChange/requestApproval', params: context })
  const empty = state().approvals[0]!
  expect(empty.canAccept).toBe(false)
  server.notice('item/fileChange/patchUpdated', { ...context, changes: [{ path: 'notes.txt', diff: '+one' }] })
  const first = state().approvals[0]!
  expect(first.detail).toContain('+one')
  server.notice('item/fileChange/patchUpdated', { ...context, changes: [{ path: 'notes.txt', diff: '+two' }] })
  expect(() => workspace.decide(first.token, 'accept')).toThrow()
  const latest = state().approvals[0]!
  expect(latest.detail).toContain('+two')
  workspace.decide(latest.token, 'accept')
  expect(server.messages).toContainEqual({ id: 'file-1', result: { decision: 'accept' } })
})

it('keeps each reply time through streaming, native user echo, restart and session deletion', async () => {
  const server = await open()
  const sending = workspace.send('question')
  const start = await server.request('turn/start')
  const context = { threadId: 'thread-a', turnId: 'one' }
  server.reply(start.id, { turn: turn('one', 'inProgress') })
  await sending
  const sentAt = state().execution!.startedAt
  const user = { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'question' }] }
  const first = { id: 'a', type: 'agentMessage', text: 'first' }
  const second = { id: 'b', type: 'agentMessage', text: 'second' }
  server.notice('item/completed', { ...context, item: user })
  server.notice('item/agentMessage/delta', { ...context, itemId: first.id, delta: 'fir' })
  const firstTime = state().items[1]!.timestamp
  expect(firstTime).toEqual(expect.any(Number))
  server.notice('item/completed', { ...context, item: first })
  server.notice('item/completed', { ...context, item: second })
  server.notice('turn/completed', { threadId: context.threadId, turn: turn('one', 'completed') })
  const times = state().items.map(item => item.timestamp)
  expect(times).toEqual([sentAt, firstTime, expect.any(Number)])

  const id = session().id
  workspace.stop()
  workspace = makeWorkspace()
  connections.length = 0
  const resuming = workspace.resume(id)
  const reopened = await handshake()
  reopened.reply((await reopened.request('thread/resume')).id, { thread: thread(context.threadId) })
  reopened.reply((await reopened.request('thread/items/list')).id, {
    data: [second, first, user].map(item => ({ turnId: context.turnId, item })),
  })
  await resuming
  expect(state().items.map(item => item.timestamp)).toEqual(times)
  expect(db.prepare('SELECT count(*) FROM reply_times').pluck().get()).toBe(2)
  workspace.deleteSession(id)
  expect(db.prepare('SELECT count(*) FROM reply_times').pluck().get()).toBe(0)
})

it('uses native timestamps and limits a legacy turn end time to the last reply', async () => {
  const indexed = store.create(cwd, 'thread-a')
  const resuming = workspace.resume(indexed.id)
  const server = await handshake()
  server.reply((await server.request('thread/resume')).id, { thread: { ...thread('thread-a'), historyMode: 'legacy' } })
  server.reply((await server.request('thread/read')).id, { thread: { id: 'thread-a', turns: [{
    id: 'one', startedAt: 1800000000, completedAt: 1800000060, items: [
      { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
      { id: 'a', type: 'agentMessage', text: 'first', createdAt: 1800000012345 },
      { id: 'b', type: 'agentMessage', text: 'progress' },
      { id: 'c', type: 'agentMessage', text: 'last' },
    ],
  }] } })
  await resuming
  expect(state().items.map(item => item.timestamp)).toEqual([1800000000000, 1800000012345, undefined, 1800000060000])
  expect(state().items.at(-1)?.turnEndFallback).toBe(true)
})

it('restores only native history after an unacknowledged disconnect, without replaying a task', async () => {
  let server = await open()
  const sent = expect(workspace.send('never retry automatically')).rejects.toThrow()
  await server.request('turn/start')
  server.process.emit('close', 1)
  await sent
  const id = session().id
  expect(session().status).toBe('unknown')
  expect(state().connected).toBe(false)
  expect(await workspace.send('disconnected').catch((error: Error) => error.message)).toContain('恢复')

  workspace.stop()
  workspace = makeWorkspace()
  expect(session().status).toBe('unknown')
  connections.length = 0
  const resuming = workspace.resume(id)
  server = await handshake()
  const resume = await server.request('thread/resume')
  expect(resume.params).toEqual({ threadId: 'thread-a', cwd, excludeTurns: true })
  server.reply(resume.id, { thread: thread('thread-a') })
  const history = await server.request('thread/items/list')
  expect(dict(history.params).sortDirection).toBe('desc')
  server.reply(history.id, { nextCursor: 'older', data: [
    { turnId: 'one', item: { id: 'a', type: 'agentMessage', text: 'saved answer' } },
    { turnId: 'one', item: { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'saved question' }] } },
  ] })
  await resuming
  expect(state().items.map((item) => item.text)).toEqual(['saved question', 'saved answer'])
  expect(state().items.map((item) => item.timestamp)).toEqual([undefined, undefined])
  expect(state().limitedHistory).toBe(true)
  expect(session().status).toBe('unknown')
  expect(server.messages).toEqual([])
})

it('reconciles persisted in-flight Codex executions as unknown', () => {
  const indexed = store.create(cwd, 'crashed')
  const execution = store.begin(indexed.id)
  store.setStatus(indexed.id, execution, 'waiting_approval', 'turn-crashed', false)
  const reopened = new SessionStore(db, 'codex')
  expect(reopened.get(indexed.id)?.status).toBe('unknown')
  expect(db.prepare('SELECT status, native_turn_id FROM executions').get()).toEqual({ status: 'unknown', native_turn_id: 'turn-crashed' })
})

it.each([true, false])('rebinds a missing native rollout only with no execution evidence (%s)', async (empty) => {
  const indexed = store.create(cwd, 'thread-a')
  if (!empty) store.begin(indexed.id)
  const resuming = workspace.resume(indexed.id)
  const completed = empty ? resuming : expect(resuming).rejects.toThrow()
  const server = await handshake()
  const resume = await server.request('thread/resume')
  server.write({ id: resume.id, error: { code: -32600, message: 'no rollout found for thread id thread-a' } })
  if (empty) {
    const start = await server.request('thread/start')
    server.reply(start.id, { thread: thread('thread-b') })
  }
  await completed
  expect(store.get(indexed.id)?.threadId).toBe(empty ? 'thread-b' : 'thread-a')
  expect(server.messages).toEqual([])
})

it('stores per-turn totals as the difference of cumulative usage, not the last sample', async () => {
  const server = await open()
  for (const total of [120, 165]) {
    const sending = workspace.send('test')
    const id = String(total)
    server.reply((await server.request('turn/start')).id, { turn: turn(id, 'inProgress') })
    await sending
    server.notice('thread/tokenUsage/updated', { threadId: 'thread-a', turnId: id,
      tokenUsage: { total: { totalTokens: total, inputTokens: total - 20, outputTokens: 20 } } })
    server.notice('turn/completed', { threadId: 'thread-a', turn: turn(id, 'completed') })
  }
  expect(state().turns.map(t => t.tokens)).toEqual([45, 120])
  expect(state().turns.every(t => t.endedAt !== null && t.endedAt >= t.startedAt)).toBe(true)
})
