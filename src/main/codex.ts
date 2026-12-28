import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import log from 'electron-log/main'
import { auditEvent } from './audit-log'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, normalize } from 'node:path'
import type { Approval, ChatModel, ChatSnapshot, Decision, ModelSelection, SandboxStatus, SessionStatus, TimelineItem } from '../shared/chat'
import { findCodexServerLauncher } from './cli'
import { messageTime } from './message-time'
import { codexInput } from '../shared/attachments'
import { TurnChanges } from './turn-changes'
import { array, CodexRpc, dict, RpcDisconnected, RpcRejected, string, type Dict, type RpcId } from './codex-rpc'
import type { SessionStore, IndexedSession } from './session-store'

const MAX_ITEMS = 100
const MAX_TEXT = 16_000
const truncated = '\n[显示内容已截断]'
const tooLong = (text: string) => text.length > MAX_TEXT
const clip = (text: string) => tooLong(text) ? text.slice(0, MAX_TEXT - truncated.length) + truncated : text
const append = (text: string, delta: string) => text.endsWith(truncated) ? text : clip(text + delta)
const nativeId = (value: unknown) => {
  const id = string(value)
  return id.length <= 256 ? id : ''
}
// Preserve line breaks, but make terminal control and bidirectional text controls visible.
const display = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
  (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
const keyFor = (turnId: string, itemId: string) => JSON.stringify([turnId, itemId])
const pathKey = (path: string) => process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path)

async function launchLocal(): Promise<ChildProcessWithoutNullStreams> {
  const launcher = await findCodexServerLauncher()
  if (!launcher) throw new Error('未找到可启动 App Server 的原生 Codex CLI。')
  // No shell, experimental capabilities, config overrides or authentication changes.
  return spawn(launcher.executable, [...launcher.args, 'app-server', '--listen', 'stdio://'], {
    cwd: homedir(), shell: false, windowsHide: true, stdio: 'pipe',
  })
}

interface ActiveTurn {
  previousTokens: number
  fileItems: Set<string>
  executionId: string
  sessionId: string
  threadId: string
  turnId: string | null
  input: string
  nativeUserId?: string
  summaryParts: Map<string, Map<number, string>>
  interrupting: boolean
  startedAt: number
}
interface PendingApproval { id: RpcId; view: Approval; restricted: boolean }

export class CodexWorkspace {
  private peer?: CodexRpc
  private selected?: IndexedSession
  private active?: ActiveTurn
  private locked = false
  private stopped = false
  private revision = 0
  private limitedHistory = false
  private sandbox?: SandboxStatus
  private models: ChatModel[] = []
  private modelSource?: { agent: string; expires: number }
  private boundThread?: string
  private setupCompleted?: (result: { success: boolean; error?: string }) => void
  private readonly closedTurns = new Set<string>()
  private readonly items = new Map<string, TimelineItem>()
  private readonly approvals = new Map<string, PendingApproval>()
  private readonly notices: string[] = []

  constructor(private readonly store: SessionStore, private readonly version: string,
    private readonly launch = launchLocal, private readonly windowsSandbox = process.platform === 'win32') {}

  changes?: TurnChanges
  trackChanges() { this.changes = new TurnChanges(() => this.changed()) }
  get busy() { return this.locked || !!this.active || !!this.changes?.busy }
  get selectedCwd() { return this.selected?.cwd }
  private get connected() { return !!this.selected && this.boundThread === this.selected.threadId && this.peer?.isOpen === true }

  renameSession(id: string, title: string) {
    if (this.busy) throw new Error('请等待当前操作结束。')
    const session = this.store.get(id)
    this.store.rename(id, title)
    if (this.selected?.id === id) this.selected.title = title
    auditEvent({ category: 'session', agent: 'codex', action: '重命名会话', sessionId: id, sessionTitle: title, details: { previousTitle: session?.title } })
    this.changed()
  }

  deleteSession(id: string) {
    if (this.busy) throw new Error('请等待当前操作结束。')
    const session = this.store.get(id)
    this.store.delete(id)
    this.changes?.forget(id)
    auditEvent({ category: 'session', agent: 'codex', action: '删除会话', sessionId: id, sessionTitle: session?.title })
    if (this.selected?.id === id) {
      const peer = this.peer
      this.peer = undefined
      this.selected = undefined
      peer?.close()
      this.items.clear()
      this.approvals.clear()
      this.notices.length = 0
      this.limitedHistory = false
    }
    this.changed()
  }

  snapshot(after?: number): ChatSnapshot | null {
    if (after === this.revision) return null
    return {
      revision: this.revision, sessions: this.store.list(), selectedId: this.selected?.id ?? null,
      connected: this.connected, busy: this.busy,
      canInterrupt: !!this.active?.turnId && !this.active.interrupting && this.peer?.isOpen === true,
      execution: this.selected ? this.store.latestExecution(this.selected.id) : null,
      notices: [...this.notices], items: [...this.items.values()],
      turns: this.selected ? this.store.turns(this.selected.id, this.items.values())
        .map(turn => ({ ...turn, changes: this.changes?.summary(turn.id) })) : [],
      approvals: [...this.approvals.values()].map(({ view }) => ({ ...view, canAccept: view.canAccept && !this.active?.interrupting })),
      limitedHistory: this.limitedHistory,
      sandbox: this.sandbox,
      models: this.models,
      approvalModes: [
        { value: 'default', label: '\u9ed8\u8ba4\u5ba1\u6279' },
        { value: 'on-request', label: '\u6309\u9700\u5ba1\u6279' },
        { value: 'never', label: '\u4e0d\u8bf7\u6c42\u5ba1\u6279' },
      ],
      tokenUsage: this.selected ? this.store.tokenUsage(this.selected.id) : { input: 0, output: 0, total: 0 },
    }
  }

  async create(pickDirectory: () => Promise<string | undefined>) {
    await this.exclusive(async () => {
      const input = await pickDirectory()
      if (!input || this.stopped) return
      const cwd = await this.directory(input)
      const peer = await this.connect()
      const result = dict(await peer.request('thread/start', { cwd, ephemeral: false }))
      this.assertConnected(peer)
      const thread = dict(result.thread)
      const threadId = this.validateThread(thread, cwd)
      const session = this.store.create(cwd, threadId)
      this.select(session)
      auditEvent({ category: 'session', agent: 'codex', action: '新建会话', sessionId: session.id, sessionTitle: session.title, details: { cwd } })
    })
  }

  async resume(id: string) {
    await this.exclusive(async () => {
      const session = this.store.get(id)
      if (!session) throw new Error('未找到该会话。')
      if (this.selected?.id === id && this.connected) return
      const cwd = await this.directory(session.cwd)
      const peer = await this.connect()
      let response: Dict
      try {
        response = dict(await peer.request('thread/resume', { threadId: session.threadId, cwd, excludeTurns: true }))
      } catch (error) {
        // Codex may defer creating the native rollout until the first turn is sent.
        // An explicit re-open may rebind an empty local session, never one with execution evidence.
        if (!(error instanceof RpcRejected) || !error.missingRollout || this.store.hasExecutions(session.id)) throw error
        const result = dict(await peer.request('thread/start', { cwd, ephemeral: false }))
        this.assertConnected(peer)
        const threadId = this.validateThread(dict(result.thread), cwd)
        this.select(this.store.rebindEmpty(session, threadId))
        this.notice('原生空会话尚未写入历史，已在同一目录重新打开。')
        return
      }
      this.assertConnected(peer)
      const thread = dict(response.thread)
      if (this.validateThread(thread, cwd) !== session.threadId) throw new RpcDisconnected()
      if (dict(thread.status).type === 'active') throw new Error('原生会话仍在执行，暂不能继续。')

      // Hydrate only a bounded page for current CLI versions. Older native threads
      // use the server's legacy history read, still subject to the JSONL size limit.
      let entries: { turnId: string; item: unknown; timestamp?: number; startedAt?: number; completedAt?: number }[]
      let limited = false
      if (thread.historyMode === 'paginated') {
        const page = dict(await peer.request('thread/items/list', { threadId: session.threadId, sortDirection: 'desc', limit: MAX_ITEMS }))
        if (!Array.isArray(page.data)) throw new RpcDisconnected()
        entries = page.data.slice(0, MAX_ITEMS).reverse().map((value) => {
          const entry = dict(value)
          return { turnId: nativeId(entry.turnId), item: entry.item, timestamp: messageTime(entry.timestamp ?? entry.createdAt) }
        })
        limited = !!page.nextCursor || page.data.length > MAX_ITEMS
      } else {
        const history = dict(dict(await peer.request('thread/read', { threadId: session.threadId, includeTurns: true })).thread)
        if (nativeId(history.id) !== session.threadId || !Array.isArray(history.turns)) throw new RpcDisconnected()
        entries = history.turns.flatMap((value) => {
          const turn = dict(value)
          const startedAt = messageTime(turn.startedAt)
          const completedAt = messageTime(turn.completedAt)
          return array(turn.items).map((item) => ({ turnId: nativeId(turn.id), item, startedAt, completedAt }))
        })
        limited = entries.length > MAX_ITEMS
      }
      this.assertConnected(peer)
      this.select(session)
      auditEvent({ category: 'session', agent: 'codex', action: '打开会话', sessionId: session.id, sessionTitle: session.title, details: { cwd } })
      this.limitedHistory = limited
      const recent = entries.slice(-MAX_ITEMS)
      const times = this.store.turnTimes(session.id, [...new Set(recent.map(entry => entry.turnId))])
      const lastReplies = new Map<string, { item: TimelineItem; endedAt?: number }>()
      for (const entry of recent) {
        if (!entry.turnId) continue
        const raw = dict(entry.item)
        this.putItem(entry.turnId, raw, true)
        const item = this.items.get(keyFor(entry.turnId, nativeId(raw.id)))
        if (!item || (item.kind !== 'user' && item.kind !== 'agent')) continue
        const turn = times.get(entry.turnId)
        item.timestamp = messageTime(raw.timestamp ?? raw.createdAt) ?? entry.timestamp
        if (item.kind === 'user') item.timestamp ??= turn?.startedAt ?? entry.startedAt
        else {
          item.timestamp ??= turn?.replies.get(item.id)
          lastReplies.set(entry.turnId, { item, endedAt: turn?.endedAt ?? entry.completedAt })
        }
      }
      // Older executions only recorded the end of the turn, never intermediate reply times.
      for (const { item, endedAt } of lastReplies.values()) {
        if (item.timestamp === undefined && endedAt) {
          item.timestamp = endedAt
          item.turnEndFallback = true
        }
      }
    })
  }

  async send(text: string, selection?: ModelSelection, images?: string[]) {
    if (this.stopped || this.busy) throw new Error('请先等待当前操作结束。')
    const session = this.selected
    const peer = this.peer
    if (!session || !peer || !this.connected) throw new Error('请先打开或恢复一个已连接的会话。')
    this.locked = true
    let active: ActiveTurn | undefined
    try {
      if (this.windowsSandbox && await this.readSandbox(peer) === 'updateRequired') {
        throw new Error('Codex 沙箱需要更新，本次消息未发送。')
      }
      if (this.changes) await this.changes.begin(session.cwd)
      this.assertConnected(peer)
      this.notices.length = 0
      const firstMessageTitle = this.store.titleFromFirstMessage(session.id, text)
      if (firstMessageTitle) session.title = firstMessageTitle
      const startedAt = Date.now()
      active = {
        previousTokens: this.store.tokenUsage(session.id).total,
        fileItems: new Set(),
        threadId: session.threadId, sessionId: session.id, executionId: this.store.begin(session.id, startedAt),
        turnId: null, input: text, summaryParts: new Map(), interrupting: false, startedAt,
      }
      this.active = active
      this.changed()
      const model = this.models.find(item => item.id === selection?.model)
      const effort = model?.efforts.includes(selection?.effort ?? '') ? selection!.effort : model?.defaultEffort
      log.info('Codex request started', { sessionId: session.id, executionId: active.executionId, model: model?.id, effort, promptLength: text.length })
      auditEvent({ category: 'request', agent: 'codex', action: '请求已发送', sessionId: session.id, sessionTitle: session.title, executionId: active.executionId, details: { model: model?.id, effort } })
      const result = dict(await peer.request('turn/start', {
        threadId: session.threadId, input: codexInput(text, images),
        ...(model && { model: model.id }), ...(effort && { effort }),
        ...(selection?.approvalMode && (selection.approvalMode === 'on-request' || selection.approvalMode === 'never') && { approvalPolicy: selection.approvalMode }),
      }))
      // A short turn can already have sent turn/completed before the RPC reply.
      if (this.active !== active) return
      const turn = dict(result.turn)
      if (!this.bindTurn(active, nativeId(turn.id))) throw new RpcDisconnected()
      log.info('Codex request accepted', { sessionId: session.id, executionId: active.executionId, turnId: active.turnId, status: string(turn.status), elapsedMs: Date.now() - active.startedAt })
      this.applyTurn(active, turn)
    } catch (error) {
      if (active) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        log.error('Codex request failed', { sessionId: active.sessionId, executionId: active.executionId, turnId: active.turnId, elapsedMs: Date.now() - active.startedAt, error: errorMessage })
        auditEvent({ category: 'request', agent: 'codex', action: '请求失败', sessionId: active.sessionId, sessionTitle: this.store.get(active.sessionId)?.title, executionId: active.executionId, details: { elapsedMs: Date.now() - active.startedAt, error: errorMessage } })
      }
      if (active && this.active === active && error instanceof RpcRejected && !active.turnId) this.finish(active, 'failed')
      else if (active && this.active === active) peer.close()
      throw error
    } finally {
      this.locked = false
      this.changed()
    }
  }

  async checkSandbox(): Promise<SandboxStatus> {
    if (!this.windowsSandbox) return 'unsupported'
    let status: SandboxStatus = 'unsupported'
    await this.exclusive(async () => { status = await this.readSandbox(this.peer ?? await this.connect()) })
    return status
  }

  async configureSandbox(): Promise<SandboxStatus> {
    if (!this.windowsSandbox) return 'unsupported'
    let status: SandboxStatus = 'unsupported'
    await this.exclusive(async () => {
      const peer = this.peer ?? await this.connect()
      status = await this.readSandbox(peer)
      if (status !== 'updateRequired' && status !== 'notConfigured') return
      const recheckWithNewProcess = status === 'notConfigured'

      let timer: ReturnType<typeof setTimeout> | undefined
      const completed = new Promise<{ success: boolean; error?: string }>((resolve) => {
        this.setupCompleted = resolve
        timer = setTimeout(() => peer.close(), 120_000)
      })
      try {
        const result = dict(await peer.request('windowsSandbox/setupStart', { mode: 'elevated', cwd: this.selected?.cwd }, 120_000))
        if (result.started !== true) throw new Error('Codex 未能启动 Windows 沙箱配置。请检查 Codex CLI 版本。')
        const completion = await completed
        if (!completion.success) {
          const detail = completion.error?.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 500)
          throw new Error(detail ? `沙箱配置失败：${detail}` : '沙箱配置未完成。若 Windows 曾弹出授权框，请确认授权后重试。')
        }
        this.assertConnected(peer)
        status = await this.readSandbox(recheckWithNewProcess ? await this.connect() : peer)
        if (status !== 'ready') throw new Error('Codex 尚未确认沙箱就绪，请重新检测。')
      } finally {
        clearTimeout(timer)
        this.setupCompleted = undefined
      }
    })
    return status
  }

  private async readSandbox(peer: CodexRpc): Promise<SandboxStatus> {
    this.assertConnected(peer)
    if (this.sandbox === 'unsupported') return 'unsupported'
    let status: SandboxStatus
    try {
      const value = dict(await peer.request('windowsSandbox/readiness')).status
      if (value !== 'ready' && value !== 'notConfigured' && value !== 'updateRequired') throw new Error('无法确认 Codex 沙箱状态。')
      status = value
    } catch (error) {
      if (!(error instanceof RpcRejected) || !error.unknownMethod) throw error
      status = 'unsupported'
    }
    this.assertConnected(peer)
    if (this.sandbox !== status) { this.sandbox = status; this.changed() }
    return status
  }

  decide(token: string, decision: Decision) {
    const peer = this.peer
    const approval = this.approvals.get(token)
    if (!approval || !peer?.isOpen || !this.active || approval.view.turnId !== this.active.turnId) {
      throw new Error('审批已失效。')
    }
    if (decision === 'accept' && this.active.interrupting) throw new Error('中断已请求，不能批准新操作。')
    if (decision === 'accept' && !approval.view.canAccept) throw new Error('审批信息不完整或请求超出本客户端支持范围。')
    this.approvals.delete(token)
    peer.reply(approval.id, { decision })
    this.updateApprovedCommand(approval.view, decision === 'accept' ? 'starting' : decision === 'decline' ? 'declined' : 'cancelled')
    if (this.active) this.persist(this.active, this.approvals.size ? 'waiting_approval' : 'running')
  }

  async interrupt() {
    const active = this.active
    const peer = this.peer
    if (!active?.turnId || active.interrupting || !peer?.isOpen) throw new Error('当前没有可中断的任务。')
    active.interrupting = true
    this.changed()
    try {
      await peer.request('turn/interrupt', { threadId: active.threadId, turnId: active.turnId })
      // An acknowledgement is not evidence that the task has ended.
      if (this.active === active) this.notice('中断请求已发送，等待 Codex 确认任务结束。')
    } catch (error) {
      if (this.active === active) active.interrupting = false
      this.changed()
      throw error
    }
  }

  disconnectForUpdate() {
    if (this.busy) throw new Error('Codex 正在运行。')
    this.modelSource = undefined
    this.peer?.close()
  }

  stop() { this.stopped = true; this.peer?.close() }

  private async directory(input: string) {
    if (!isAbsolute(input)) throw new Error('请选择本机工作目录。')
    try {
      const path = await realpath(input)
      if ((await stat(path)).isDirectory()) return path
    } catch { /* Report one safe error instead of exposing filesystem internals. */ }
    throw new Error('所选工作目录已不存在或不可访问。')
  }

  private async exclusive(operation: () => Promise<void>) {
    if (this.stopped || this.busy) throw new Error('请先等待当前操作结束。')
    this.locked = true
    this.changed()
    const previousPeer = this.peer
    try { await operation() }
    catch (error) { if (this.peer !== previousPeer) this.peer?.close(); throw error }
    finally { this.locked = false; this.changed() }
  }

  private validateThread(thread: Dict, cwd: string) {
    const id = nativeId(thread.id)
    const remoteCwd = string(thread.cwd)
    if (!id || !isAbsolute(remoteCwd) || pathKey(remoteCwd) !== pathKey(cwd)) {
      throw new Error('Codex 返回的会话信息或工作目录与请求不一致。')
    }
    return id
  }

  private select(session: IndexedSession) {
    this.selected = session
    this.boundThread = session.threadId
    this.items.clear()
    this.approvals.clear()
    this.notices.length = 0
    this.limitedHistory = false
    this.changed()
  }

  private assertConnected(peer: CodexRpc) {
    if (this.stopped || this.peer !== peer || !peer.isOpen) throw new RpcDisconnected()
  }

  private async connect() {
    if (this.stopped) throw new RpcDisconnected()
    this.peer?.close()
    this.boundThread = undefined
    this.sandbox = undefined
    this.closedTurns.clear()
    const child = await this.launch()
    const peer = new CodexRpc(child.stdout, child.stdin, {
      notification: (method, params) => { if (this.peer === peer) this.onNotice(method, params) },
      request: (id, method, params) => this.onRequest(peer, id, method, params),
      closed: () => {
        if (!child.killed && child.exitCode === null) child.kill()
        if (this.peer !== peer) return
        this.peer = undefined
        this.setupCompleted?.({ success: false })
        if (this.active) {
          try { this.finish(this.active, 'unknown') }
          catch { this.notice('无法保存本地执行状态。请重新启动 ForgeDesk 检查。') }
          this.notice('连接断开，上一轮结果未知。恢复会话不会自动重发任务。')
        }
        this.changed()
      },
    })
    child.stderr.resume() // Drain without logging stdout/stderr or model content.
    child.on('error', () => peer.close())
    child.on('close', () => peer.close())
    if (this.stopped) { peer.close(); throw new RpcDisconnected() }
    this.peer = peer
    const result = dict(await peer.request('initialize', {
      clientInfo: { name: 'forgedesk', title: 'ForgeDesk', version: this.version },
      capabilities: { experimentalApi: false, requestAttestation: false },
    }, 8_000))
    this.assertConnected(peer)
    if (!string(result.userAgent)) throw new RpcDisconnected()
    peer.notify('initialized')
    if (this.models.length && this.modelSource && this.modelSource.agent === result.userAgent && this.modelSource.expires > Date.now()) {
      this.changed()
      return peer
    }
    try {
      const listed = dict(await peer.request('model/list', {}))
      this.models = array(listed.data).map(value => {
        const item = dict(value)
        const efforts = array(item.supportedReasoningEfforts).map(value => string(dict(value).reasoningEffort)).filter(Boolean)
        return { id: string(item.model), name: string(item.displayName) || string(item.model), efforts,
          defaultEffort: string(item.defaultReasoningEffort) || efforts[0] || '' }
      }).filter(item => item.id).slice(0, 100)
      this.modelSource = { agent: string(result.userAgent), expires: Date.now() + 300_000 }
    } catch { this.models = [] }
    this.changed()
    return peer
  }

  onChange?: () => void
  private changed() { this.revision++; this.onChange?.() }
  private notice(text: string) {
    if (this.notices.at(-1) !== text) this.notices.push(text)
    if (this.notices.length > 5) this.notices.shift()
    this.changed()
  }

  private bindTurn(active: ActiveTurn, id: string) {
    if (!id || this.closedTurns.has(id) || (active.turnId && active.turnId !== id)) return false
    if (!active.turnId) {
      active.turnId = id
      this.setItem({ id: `local-user:${active.executionId}`, turnId: id, kind: 'user', title: '', text: active.input })
    }
    return true
  }

  private persist(active: ActiveTurn, status: SessionStatus, ended = false) {
    if (this.selected?.id !== active.sessionId) return
    if (!ended && this.selected.status === status) { this.changed(); return }
    this.store.setStatus(active.sessionId, active.executionId, status, active.turnId, ended)
    this.selected.status = status
    this.changed()
  }

  private finish(active: ActiveTurn, status: SessionStatus) {
    log.info('Codex request finished', { sessionId: active.sessionId, executionId: active.executionId, turnId: active.turnId, status, elapsedMs: Date.now() - active.startedAt })
    const usage = this.store.tokenUsage(active.sessionId)
    auditEvent({ category: 'request', agent: 'codex', action: '请求结束', sessionId: active.sessionId, sessionTitle: this.store.get(active.sessionId)?.title, executionId: active.executionId, details: { status, elapsedMs: Date.now() - active.startedAt, inputTokens: usage.input, outputTokens: usage.output } })
    if (active.turnId) {
      this.closedTurns.add(active.turnId)
      if (this.closedTurns.size > MAX_ITEMS) this.closedTurns.delete(this.closedTurns.values().next().value!)
    }
    this.active = undefined
    if (!this.stopped && this.selected) void this.changes?.finish(this.selected.cwd, active.sessionId, active.executionId)
    for (const { view } of this.approvals.values()) this.updateApprovedCommand(view, status === 'unknown' ? 'unknown' : 'cancelled')
    for (const [key, item] of this.items) {
      if (item.turnId === active.turnId && item.kind === 'command' && (item.status === 'starting' || item.status === 'inProgress')) {
        this.items.set(key, { ...item, status: status === 'interrupted' ? 'cancelled' : 'unknown' })
      }
    }
    this.approvals.clear()
    this.changed()
    this.persist(active, status, true)
  }

  private applyTurn(active: ActiveTurn, turn: Dict) {
    for (const value of array(turn.items).slice(-MAX_ITEMS)) this.putItem(active.turnId!, dict(value), turn.status !== 'inProgress')
    switch (turn.status) {
      case 'completed': case 'failed': case 'interrupted': this.finish(active, turn.status); break
      case 'inProgress': this.persist(active, this.approvals.size ? 'waiting_approval' : 'running'); break
      default: this.peer?.close()
    }
  }

  private onNotice(method: string, params: Dict) {
    if (method === 'windowsSandbox/setupCompleted') {
      if (params.mode === 'elevated' && typeof params.success === 'boolean') {
        this.setupCompleted?.({ success: params.success, error: string(params.error) || undefined })
      }
      return
    }
    const active = this.active
    if (!active || params.threadId !== active.threadId) return
    if (method === 'thread/tokenUsage/updated') {
      if (active.turnId && params.turnId && params.turnId !== active.turnId) return
      const value = dict(params.tokenUsage)
      const totals = dict(value.total ?? value)
      const input = Number(totals.inputTokens ?? totals.input_tokens)
      const output = Number(totals.outputTokens ?? totals.output_tokens)
      const total = Number(totals.totalTokens ?? totals.total_tokens)
      if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0 && Number.isSafeInteger(total) && total >= 0) {
        this.store.setTokenUsage(active.sessionId, input, output, total)
        this.store.recordTokens(active.executionId, total - active.previousTokens)
        this.changed()
      }
      return
    }
    if (method === 'serverRequest/resolved') {
      for (const [token, approval] of this.approvals) {
        if (approval.id !== params.requestId) continue
        this.approvals.delete(token)
        this.updateApprovedCommand(approval.view, 'unknown')
        this.persist(active, this.approvals.size ? 'waiting_approval' : 'running')
        break
      }
      return
    }
    if (method === 'turn/started' || method === 'turn/completed') {
      const turn = dict(params.turn)
      if (!this.bindTurn(active, nativeId(turn.id))) return
      if (method === 'turn/completed' && turn.status === 'inProgress') return this.peer?.close()
      this.applyTurn(active, turn)
      return
    }
    const turnId = nativeId(params.turnId)
    switch (method) {
      case 'item/started': case 'item/completed': case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/commandExecution/outputDelta': case 'item/fileChange/patchUpdated':
      case 'turn/diff/updated': case 'error': break
      default: return // Includes thread/started: creation is committed only from the RPC reply.
    }
    if (!this.bindTurn(active, turnId)) return
    const id = nativeId(params.itemId)
    const key = keyFor(turnId, id)
    const previous = this.items.get(key)
    switch (method) {
      case 'item/started': case 'item/completed':
        this.putItem(turnId, dict(params.item), method === 'item/completed')
        break
      case 'item/reasoning/summaryTextDelta': {
        const delta = string(params.delta)
        const index = params.summaryIndex
        if (!id || !delta || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 32) return
        if (previous && (previous.kind !== 'reasoningSummary' || previous.status !== 'inProgress')) return
        if (!active.summaryParts.has(id) && active.summaryParts.size >= MAX_ITEMS) return
        const parts = active.summaryParts.get(id) ?? new Map<number, string>()
        parts.set(index, append(parts.get(index) ?? '', display(delta)))
        active.summaryParts.set(id, parts)
        const text = clip([...parts].sort(([a], [b]) => a - b).map(([, value]) => value).join('\n\n'))
        this.setItem({ id, turnId, kind: 'reasoningSummary', title: '', text, status: 'inProgress' })
        break
      }
      case 'item/agentMessage/delta': case 'item/commandExecution/outputDelta': {
        if (!id || !string(params.delta)) return
        const kind = method === 'item/agentMessage/delta' ? 'agent' : 'command'
        if (previous && (previous.kind !== kind || !['inProgress', 'starting', 'waitingApproval'].includes(previous.status ?? ''))) return
        this.setItem({ id, turnId, kind, title: previous?.title ?? (kind === 'agent' ? 'Codex' : '命令输出'),
          text: append(previous?.text ?? '', string(params.delta)), status: 'inProgress', command: previous?.command })
        break
      }
      case 'item/fileChange/patchUpdated':
        if (id) this.putItem(turnId, { id, type: 'fileChange', changes: params.changes }, false, true)
        break
      case 'turn/diff/updated':
        this.setItem({ id: 'diff', turnId, kind: 'diff', title: '本轮 Diff', text: clip(string(params.diff)) })
        break
      case 'error': this.notice(params.willRetry === true ? 'Codex 遇到错误，正在重试。' : 'Codex 报告错误，请查看任务状态。'); break
    }
  }

  private onRequest(peer: CodexRpc, id: RpcId, method: string, params: Dict) {
    const command = method === 'item/commandExecution/requestApproval'
    if (!command && method !== 'item/fileChange/requestApproval') return peer.unsupported(id)
    if ([...this.approvals.values()].some((approval) => approval.id === id)) return
    const active = this.active
    const turnId = nativeId(params.turnId)
    const itemId = nativeId(params.itemId)
    if (!active || params.threadId !== active.threadId || !itemId || !this.bindTurn(active, turnId) || this.approvals.size >= 20) {
      peer.reply(id, { decision: 'decline' })
      return
    }
    const token = randomUUID()
    const item = this.items.get(keyFor(turnId, itemId))
    const text = command ? display(string(params.command)) : item?.kind === 'files' ? display(item.text) : ''
    const cwd = display(string(params.cwd))
    const restricted = command
      ? !isAbsolute(cwd) || tooLong(cwd) || !!params.networkApprovalContext || (params.kind !== undefined && params.kind !== 'command')
      : !!params.grantRoot
    const view: Approval = { token, turnId, itemId, kind: command ? 'command' : 'files',
      cwd: clip(cwd || `未提供；会话目录为 ${display(this.selected?.cwd || '')}`),
      reason: clip(display(string(params.reason))), detail: clip(text),
      canAccept: !restricted && !!text.trim() && !tooLong(text) && !text.endsWith(truncated),
    }
    if (command && (!item || item.kind === 'command')) {
      this.setItem({ id: itemId, turnId, kind: 'command', title: '命令', text: item?.text ?? '', status: 'waitingApproval',
        command: { line: view.detail, cwd: cwd ? view.cwd : item?.command?.cwd } })
    }
    this.approvals.set(token, { id, view, restricted })
    if (command) {
      log.info('Codex command approval requested', { sessionId: active.sessionId, executionId: active.executionId, turnId, itemId, command: view.detail, cwd: view.cwd, canAccept: view.canAccept })
      auditEvent({ category: 'command', agent: 'codex', action: '命令等待审批', sessionId: active.sessionId, sessionTitle: this.selected?.title, executionId: active.executionId, details: { command: view.detail, cwd: view.cwd } })
    }
    this.persist(active, 'waiting_approval')
  }

  private updateApprovedCommand(view: Approval, status: string) {
    if (view.kind !== 'command') return
    const key = keyFor(view.turnId, view.itemId)
    const item = this.items.get(key)
    if (item?.kind === 'command' && item.status === 'waitingApproval') this.items.set(key, { ...item, status })
  }

  private setItem(item: TimelineItem, storageId = item.id) {
    // Diff is its own slot, even if a native item happens to have the id 'diff'.
    const key = item.kind === 'diff' ? JSON.stringify([item.turnId]) : keyFor(item.turnId, storageId)
    const active = this.active
    if (active?.turnId === item.turnId && (item.kind === 'user' || item.kind === 'agent')) {
      const previousTime = this.items.get(key)?.timestamp
      item.timestamp = previousTime ?? (item.kind === 'user' ? active.startedAt : Date.now())
      if (item.kind === 'agent' && previousTime === undefined) {
        this.store.recordReplyTime(active.executionId, item.id, item.timestamp)
      }
    }
    this.items.set(key, item)
    if (this.items.size > MAX_ITEMS) {
      this.items.delete(this.items.keys().next().value!)
      this.limitedHistory = true
    }
    if (item.kind === 'files') {
      const detail = clip(display(item.text))
      for (const [oldToken, approval] of [...this.approvals]) {
        const { view, restricted } = approval
        if (view.turnId !== item.turnId || view.itemId !== item.id || view.kind !== 'files' || view.detail === detail) continue
        // Invalidate buttons rendered for a different patch.
        this.approvals.delete(oldToken)
        const token = randomUUID()
        this.approvals.set(token, { ...approval, view: { ...view, token, detail,
          canAccept: !restricted && !!detail.trim() && !detail.endsWith(truncated) } })
      }
    }
    this.changed()
  }

  private putItem(turnId: string, item: Dict, final: boolean, replacePatch = false) {
    const id = nativeId(item.id)
    if (!id || !string(item.type)) return
    const previous = this.items.get(keyFor(turnId, id))
    if (!final && previous && !['inProgress', 'starting', 'waitingApproval', 'unknown'].includes(previous.status ?? '')) return
    let view: TimelineItem
    const status = clip(string(item.status)) || (final ? 'completed' : 'inProgress')
    const base = { id, turnId, status }
    switch (item.type) {
      case 'userMessage':
        view = { ...base, kind: 'user', title: '你', text: array(item.content).map(dict).filter((content) => content.type === 'text')
          .map((content) => string(content.text)).join('\n') }; break
      case 'agentMessage':
        view = { ...base, kind: 'agent', title: 'Codex', text: final ? string(item.text) || previous?.text || '' : previous?.text || string(item.text) }; break
      case 'commandExecution': {
        const line = clip(display(string(item.command))) || previous?.command?.line || ''
        const cwd = clip(display(string(item.cwd))) || previous?.command?.cwd
        const exitCode = typeof item.exitCode === 'number' && Number.isSafeInteger(item.exitCode) ? item.exitCode : previous?.command?.exitCode
        if (previous?.kind !== 'command' || previous.status !== status) {
          log.info('Codex command state', { turnId, itemId: id, status, command: line, cwd, exitCode })
          auditEvent({ category: 'command', agent: 'codex', action: `命令${status}`, sessionId: this.active?.sessionId ?? this.selected?.id, sessionTitle: this.selected?.title, executionId: this.active?.executionId, details: { command: line, cwd, exitCode: exitCode ?? null } })
        }
        view = { ...base, kind: 'command', title: '命令', command: { line, cwd, exitCode },
          text: (final ? string(item.aggregatedOutput) : '') || previous?.text || string(item.aggregatedOutput) }
        break
      }
      case 'fileChange': {
        const changes = array(item.changes).map(dict)
        if (this.active && this.selected && final && status === 'completed' && !this.active.fileItems.has(id)) {
          this.active.fileItems.add(id)
          for (const change of changes) this.changes?.report(this.selected.cwd, string(change.path), { diff: string(change.diff) })
        }
        const complete = changes.length > 0 && changes.every((change) => !!string(change.path) && typeof change.diff === 'string')
        const text = complete ? changes.map((change) => `${string(change.path)}\n${string(change.diff)}`).join('\n\n') : ''
        view = { ...base, kind: 'files', title: '文件变更', text: replacePatch ? text : text || previous?.text || '' }
        break
      }
      case 'plan': view = { ...base, kind: 'tool', title: '计划', text: string(item.text) }; break
      case 'reasoning': {
        // The app server separates the public summary from raw content.
        const summary = array(item.summary).map(string).filter(Boolean).join('\n\n')
        const text = (final && display(summary)) || previous?.text || display(summary)
        if (!text) return
        view = { ...base, kind: 'reasoningSummary', title: '', text }; break
      }
      default: view = { ...base, kind: 'tool', title: clip(display(string(item.type))), text: '' }
    }
    const active = this.active
    if (view.kind === 'user' && active?.turnId === turnId && (id === active.nativeUserId || (!active.nativeUserId && view.text === active.input))) {
      active.nativeUserId = id
      this.setItem({ ...view, text: clip(view.text) }, `local-user:${active.executionId}`)
    } else this.setItem({ ...view, text: clip(view.text) })
  }
}
