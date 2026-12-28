import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import log from 'electron-log/main'
import { auditEvent } from './audit-log'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import type { Approval, ChatModel, ChatSnapshot, Decision, ModelSelection, SessionStatus } from '../shared/chat'
import { locateCli, type Launcher } from './cli'
import { readClaudeHistory } from './claude-history'
import { ClaudeLines, ClaudeMessages, isSessionId } from './claude-stream'
import { claudeInput } from '../shared/attachments'
import { TurnChanges } from './turn-changes'
import { array, dict, string, type Dict } from './codex-rpc'
import type { IndexedSession, SessionStore } from './session-store'

interface ClaudeCli { launcher: Launcher; partial: boolean; effort: boolean; hostApproval?: boolean; permissionMode?: boolean }
const CLAUDE_MODELS: ChatModel[] = [
  { id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  { id: 'opus', name: 'Opus', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
  { id: 'haiku', name: 'Haiku', efforts: [], defaultEffort: '' },
]
async function detectClaude(): Promise<ClaudeCli> {
  const launcher = await locateCli('claude')
  if (!launcher || 'unsupportedPath' in launcher) throw new Error('未找到可启动的 Claude Code CLI，请检查环境诊断。')
  const { stdout } = await promisify(execFile)(launcher.executable, [...launcher.args, '--help'], {
    cwd: homedir(), windowsHide: true, shell: false, timeout: 8000, maxBuffer: 256 * 1024,
  })
  if (!['--print', '--output-format', 'stream-json', '--resume', '--verbose'].every(flag => stdout.includes(flag))) {
    throw new Error('当前 Claude Code CLI 不支持所需的结构化会话参数。')
  }
  return { launcher, partial: stdout.includes('--include-partial-messages'), effort: stdout.includes('--effort'),
    hostApproval: stdout.includes('--input-format') && stdout.includes('--permission-prompts <target>'),
    permissionMode: stdout.includes('--permission-mode') }
}

function launchClaude({ launcher, partial, effort, hostApproval }: ClaudeCli, cwd: string, sessionId: string, selection?: ModelSelection) {
  const args = [...launcher.args, '--print', '--verbose', '--output-format', 'stream-json']
  if (selection?.model) args.push('--model', selection.model)
  if (effort && selection?.effort) args.push('--effort', selection.effort)
  if (selection?.approvalMode && ['acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'].includes(selection.approvalMode)) {
    args.push('--permission-mode', selection.approvalMode)
  }
  if (hostApproval) args.push('--input-format', 'stream-json', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio')
  if (partial) args.push('--include-partial-messages')
  if (sessionId) args.push('--resume', sessionId)
  return spawn(launcher.executable, args, { cwd, shell: false, windowsHide: true, stdio: 'pipe' })
}

interface Run {
  child: ChildProcessWithoutNullStreams
  session: IndexedSession
  execution: string
  interrupting: boolean
  malformed: boolean
  result?: 'completed' | 'failed'
  usageRecorded?: boolean
  denied: boolean
  initialization?: { id: string; text: string; images?: string[]; timer: ReturnType<typeof setTimeout> }
  approvals: Map<string, { requestId: string; input: Dict; view: Approval }>
  commands: Map<string, string>
  edits: Map<string, Dict>
  seenRequests: Set<string>
  startedAt: number
}

// Only approve commands whose complete executable input can be reviewed in the card.
const bashFields = new Set(['command', 'description', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox'])
const reviewableBash = (input: Dict, command: string) => command.trim().length > 0 && command.length <= 16_000 &&
  !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(command.replace(/[\n\t]/g, '')) &&
  Object.keys(input).every(key => bashFields.has(key)) &&
  (input.run_in_background === undefined || input.run_in_background === false) &&
  (input.dangerouslyDisableSandbox === undefined || input.dangerouslyDisableSandbox === false) &&
  (input.description === undefined || typeof input.description === 'string') &&
  (input.timeout === undefined || Number.isSafeInteger(input.timeout) && (input.timeout as number) > 0)

function writeFrame(run: Run, frame: Dict) {
  run.child.stdin.write(`${JSON.stringify(frame)}\n`, 'utf8')
}

function reply(run: Run, requestId: string, response: Dict) {
  writeFrame(run, { type: 'control_response', response: { request_id: requestId, subtype: 'success', response } })
}

export class ClaudeWorkspace {
  private revision = 0
  onChange?: () => void
  private changed() { this.revision++; this.onChange?.() }
  private locked = false
  private stopped = false
  private selected?: IndexedSession
  private cli?: ClaudeCli
  private detectedAt = 0
  private active?: Run
  private messages = new ClaudeMessages()
  private notices: string[] = []
  private trusted = false

  constructor(private readonly store: SessionStore,
    private readonly confirmDirectory: (cwd: string) => Promise<boolean>,
    private readonly detect = detectClaude, private readonly launch = launchClaude) {}

  changes?: TurnChanges
  trackChanges() { this.changes = new TurnChanges(() => { this.changed() }) }
  get busy() { return this.locked || !!this.active || !!this.changes?.busy }
  get selectedCwd() { return this.selected?.cwd }

  renameSession(id: string, title: string) {
    if (this.busy) throw new Error('请等待当前操作结束。')
    const session = this.store.get(id)
    this.store.rename(id, title)
    if (this.selected?.id === id) this.selected.title = title
    auditEvent({ category: 'session', agent: 'claude', action: '重命名会话', sessionId: id, sessionTitle: title, details: { previousTitle: session?.title } })
    this.changed()
  }

  deleteSession(id: string) {
    if (this.busy) throw new Error('请等待当前操作结束。')
    const session = this.store.get(id)
    this.store.delete(id)
    this.changes?.forget(id)
    auditEvent({ category: 'session', agent: 'claude', action: '删除会话', sessionId: id, sessionTitle: session?.title })
    if (this.selected?.id === id) {
      this.selected = undefined
      this.cli = undefined
      this.messages = new ClaudeMessages()
      this.notices = []
    }
    this.changed()
  }

  snapshot(after?: number): ChatSnapshot | null {
    if (after === this.revision) return null
    return {
      revision: this.revision, sessions: this.store.list(), selectedId: this.selected?.id ?? null,
      connected: !!this.cli && !!this.selected, busy: this.busy,
      canInterrupt: !!this.active && !this.active.interrupting && !this.active.malformed && !this.active.result,
      execution: this.selected ? this.store.latestExecution(this.selected.id) : null,
      items: [...this.messages.items], limitedHistory: this.messages.limited,
      turns: this.selected ? this.store.turns(this.selected.id, this.messages.items)
        .map(turn => ({ ...turn, changes: this.changes?.summary(turn.id) })) : [],
      approvals: this.active ? [...this.active.approvals.values()].map(item => item.view) : [], notices: [...this.notices],
      models: this.cli?.effort ? CLAUDE_MODELS : CLAUDE_MODELS.map(item => ({ ...item, efforts: [], defaultEffort: '' })),
      approvalModes: this.cli?.permissionMode ? [
        { value: 'default', label: '\u9ed8\u8ba4\u5ba1\u6279' },
        { value: 'acceptEdits', label: '\u81ea\u52a8\u5141\u8bb8\u6587\u4ef6\u7f16\u8f91' },
        { value: 'plan', label: '\u4ec5\u89c4\u5212' },
        { value: 'dontAsk', label: '\u62d2\u7edd\u9700\u5ba1\u6279\u64cd\u4f5c' },
        { value: 'bypassPermissions', label: '\u7ed5\u8fc7\u6743\u9650\u68c0\u67e5' },
      ] : [{ value: 'default', label: '\u9ed8\u8ba4\u5ba1\u6279' }],
      tokenUsage: this.selected ? this.store.tokenUsage(this.selected.id) : { input: 0, output: 0, total: 0 },
    }
  }

  private async exclusive(operation: () => Promise<void>) {
    if (this.stopped || this.busy) throw new Error('请先等待当前操作结束。')
    this.locked = true
    this.changed()
    try { await operation() } finally { this.locked = false; this.changed() }
  }

  create(pickDirectory: () => Promise<string | undefined>) {
    return this.exclusive(async () => {
      const input = await pickDirectory()
      if (input) await this.select(input)
    })
  }

  resume(id: string) {
    return this.exclusive(async () => {
      const session = this.store.get(id)
      if (!session) throw new Error('未找到该 Claude 会话。')
      if (!this.cli || this.selected?.id !== id) await this.select(session.cwd, session)
    })
  }

  private async select(input: string, existing?: IndexedSession) {
    if (!isAbsolute(input)) throw new Error('请选择本机工作目录。')
    const cwd = await realpath(input)
    if (!(await stat(cwd)).isDirectory() || (existing && cwd !== existing.cwd)) throw new Error('所选工作目录已变更，请重新选择。')
    if (existing?.threadId && !isSessionId(existing.threadId)) throw new Error('原生 Claude 会话标识无效。')
    const cached = this.cli && Date.now() - this.detectedAt < 300_000
    const cli = cached && this.cli ? this.cli : await this.detect()
    if (!cached) this.detectedAt = Date.now()
    const messages = existing?.threadId
      ? await readClaudeHistory(cwd, existing.threadId).catch(() => new ClaudeMessages()) : new ClaudeMessages()
    if (this.stopped) return
    this.selected = existing ?? this.store.create(cwd, null)
    auditEvent({ category: 'session', agent: 'claude', action: existing ? '打开会话' : '新建会话', sessionId: this.selected.id, sessionTitle: this.selected.title, details: { cwd } })
    this.cli = cli
    this.trusted = false
    this.messages = messages
    this.notices = []
    if (existing?.threadId && !messages.items.length) this.notices.push('未能预览历史。发送时将通过 Claude 原生会话 ID 继续，不会自动新建。')
    if (!cli.partial) this.notices.push('此版本不提供逐字流式输出，将按完整消息显示。')
  }

  send(text: string, selection?: ModelSelection, images?: string[]) {
    return this.exclusive(async () => {
      const session = this.selected
      if (!session || !this.cli) throw new Error('请先打开 Claude 会话。')
      if (images?.length && !this.cli.hostApproval) throw new Error('当前 Claude CLI 不支持结构化图片输入，请更新或移除图片。')
      if (!this.trusted && !await this.confirmDirectory(session.cwd)) throw new Error('已取消发送，草稿已保留。')
      if (this.stopped) return
      if (await realpath(session.cwd) !== session.cwd) throw new Error('工作目录已变更，请重新选择。')
      if (this.stopped) return
      this.trusted = true
      if (this.changes) await this.changes.begin(session.cwd)
      if (this.stopped) return
      const firstMessageTitle = this.store.titleFromFirstMessage(session.id, text)
      if (firstMessageTitle) session.title = firstMessageTitle
      const execution = this.store.begin(session.id)
      let child: ChildProcessWithoutNullStreams
      const model = CLAUDE_MODELS.find(item => item.id === selection?.model)
      const permissionMode = selection?.approvalMode && ['acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'].includes(selection.approvalMode) && this.cli.permissionMode
        ? selection.approvalMode : undefined
      const selected = model ? {
        model: model.id,
        effort: this.cli.effort && model.efforts.includes(selection?.effort ?? '') ? selection!.effort : '',
        approvalMode: permissionMode,
      } : undefined
      try { child = this.launch(this.cli, session.cwd, session.threadId, selected) }
      catch (error) {
        log.error('Claude process launch failed', { sessionId: session.id, executionId: execution, cwd: session.cwd, error: error instanceof Error ? error.message : String(error) })
        this.store.setStatus(session.id, execution, 'failed', null, true)
        throw new Error('无法启动 Claude Code CLI。')
      }
      const run: Run = { child, session, execution, interrupting: false, malformed: false, denied: false,
        approvals: new Map(), commands: new Map(), edits: new Map(), seenRequests: new Set(), startedAt: Date.now() }
      log.info('Claude request started', { sessionId: session.id, executionId: execution, cwd: session.cwd, model: selected?.model, effort: selected?.effort, approvalMode: selected?.approvalMode, promptLength: text.length, pid: child.pid })
      auditEvent({ category: 'request', agent: 'claude', action: '请求已发送', sessionId: session.id, sessionTitle: session.title, executionId: execution, details: { model: selected?.model, effort: selected?.effort, approvalMode: selected?.approvalMode } })
      this.active = run
      this.notices = []
      if (!this.cli.hostApproval) this.notices.push('此版本不支持应用内审批，需确认的操作不会由 ForgeDesk 放行。')
      this.messages.user(text, run.startedAt, execution)
      const lines = new ClaudeLines(frame => this.onFrame(run, frame))
      const fail = () => {
        if (this.active !== run || run.interrupting || run.malformed) return
        run.malformed = true
        run.approvals.clear()
        this.changed()
        child.kill()
      }
      child.stdout.on('data', (chunk: Buffer) => {
        if (this.active !== run || run.malformed || run.interrupting) return
        try { lines.push(chunk) } catch { fail() }
      })
      child.stderr.resume() // Drain without forwarding or logging CLI diagnostics.
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', fail)
      child.on('error', error => {
        log.error('Claude process error', { sessionId: session.id, executionId: execution, pid: child.pid, error: error.message })
        if (this.active !== run) return
        if (!child.pid) this.finish(run, 'failed', '无法启动 Claude Code CLI，请检查本机安装。')
        else { this.notices = ['Claude 进程出现错误，请检查任务状态。']; this.changed() }
      })
      child.once('close', (code) => {
        log.info('Claude process closed', { sessionId: session.id, executionId: execution, pid: child.pid, exitCode: code, result: run.result, elapsedMs: Date.now() - run.startedAt })
        if (this.active !== run) return
        if (run.interrupting) return this.finish(run, 'interrupted', '已终止本轮 Claude 进程，已执行的操作不会撤销。')
        try { if (!run.malformed) lines.flush() } catch { run.malformed = true }
        if (run.malformed) return this.finish(run, 'unknown', 'Claude 输出异常，任务结果未知。未自动重发。')
        if (run.result === 'failed' || code !== 0 && code !== null) {
          return this.finish(run, 'failed', 'Claude 执行失败，请在本机终端检查登录、会话和权限。未自动重发。')
        }
        if (!run.result || !session.threadId || code !== 0) return this.finish(run, 'unknown', 'Claude 意外结束，未收到完整结果。未自动重发。')
        this.finish(run, 'completed')
      })
      // The prompt is never placed on the process command line or interpreted by a shell.
      if (this.cli.hostApproval) {
        const id = randomUUID()
        run.initialization = { id, text, images, timer: setTimeout(fail, 12_000) }
        writeFrame(run, { type: 'control_request', request_id: id, request: { subtype: 'initialize', hooks: {} } })
      } else child.stdin.end(text, 'utf8')
    })
  }

  private onControl(run: Run, frame: Dict) {
    if (frame.type === 'control_response') {
      const response = dict(frame.response)
      const init = run.initialization
      if (!init || response.request_id !== init.id || response.subtype !== 'success') throw new Error('Claude 审批通道初始化失败。')
      clearTimeout(init.timer)
      run.initialization = undefined
      writeFrame(run, { type: 'user', message: { role: 'user', content: claudeInput(init.text, init.images) }, parent_tool_use_id: null, session_id: '' })
      return
    }
    if (frame.type === 'control_cancel_request') {
      for (const [token, pending] of run.approvals) {
        if (pending.requestId !== frame.request_id) continue
        run.approvals.delete(token)
        this.messages.commandStatus(pending.view.itemId, 'cancelled')
        this.updateApprovalStatus(run)
        break
      }
      return
    }
    const requestId = string(frame.request_id)
    if (!requestId || requestId.length > 256 || run.seenRequests.has(requestId) || run.seenRequests.size >= 1000 || run.initialization) {
      throw new Error('无效的 Claude 审批请求。')
    }
    run.seenRequests.add(requestId)
    const request = dict(frame.request)
    const input = dict(request.input)
    const command = string(input.command)
    const toolId = string(request.tool_use_id)
    if (request.subtype !== 'can_use_tool' || request.tool_name !== 'Bash' || !toolId || toolId.length > 256 || run.approvals.size >= 20) {
      run.denied = true
      reply(run, requestId, { behavior: 'deny', message: 'ForgeDesk does not support reviewing this permission request.' })
      return
    }
    const token = randomUUID()
    const view: Approval = {
      token, kind: 'command', turnId: this.messages.turnId, itemId: toolId,
      cwd: `会话目录 ${ClaudeMessages.display(run.session.cwd)}（CLI 未提供命令目录）`, reason: '',
      detail: ClaudeMessages.display(command), canAccept: reviewableBash(input, command),
    }
    this.messages.commandStatus(toolId, 'waitingApproval', command)
    run.approvals.set(token, { requestId, input, view })
    run.commands.set(toolId, command)
    log.info('Claude command approval requested', { sessionId: run.session.id, executionId: run.execution, turnId: view.turnId, itemId: toolId, command, cwd: run.session.cwd, canAccept: view.canAccept })
    auditEvent({ category: 'command', agent: 'claude', action: '命令等待审批', sessionId: run.session.id, sessionTitle: run.session.title, executionId: run.execution, details: { command, cwd: run.session.cwd } })
    this.updateApprovalStatus(run)
  }

  private updateApprovalStatus(run: Run) {
    this.store.setStatus(run.session.id, run.execution, run.approvals.size ? 'waiting_approval' : 'running', null, false)
    this.changed()
  }

  decide(token: string, decision: Decision) {
    const run = this.active
    const pending = run?.approvals.get(token)
    if (!run || !pending || run.interrupting || run.malformed || run.result || !run.child.stdin.writable) throw new Error('此审批请求已失效。')
    if (decision === 'accept' && !pending.view.canAccept) throw new Error('命令无法完整审核，不能批准。')
    run.approvals.delete(token)
    log.info('Claude command approval decided', { sessionId: run.session.id, executionId: run.execution, itemId: pending.view.itemId, decision, command: pending.view.detail, cwd: run.session.cwd })
    if (decision === 'cancel') {
      this.messages.commandStatus(pending.view.itemId, 'cancelled')
      this.interrupt()
      return
    }
    if (decision === 'accept') {
      this.messages.commandStatus(pending.view.itemId, 'inProgress')
      reply(run, pending.requestId, { behavior: 'allow', updatedInput: pending.input })
    } else {
      run.denied = true
      this.messages.commandStatus(pending.view.itemId, 'declined')
      reply(run, pending.requestId, { behavior: 'deny', message: 'The user declined this command.' })
    }
    this.updateApprovalStatus(run)
  }

  private onFrame(run: Run, frame: Dict) {
    if (run.result) return
    if (frame.type === 'control_request' || frame.type === 'control_response' || frame.type === 'control_cancel_request') {
      if (!this.cli?.hostApproval) throw new Error('未建立 Claude 审批通道。')
      this.onControl(run, frame)
      this.changed()
      return
    }
    const id = string(frame.session_id)
    if (id && (frame.type === 'result' || (frame.type === 'system' && frame.subtype === 'init'))) {
      if (!isSessionId(id) || (run.session.threadId && run.session.threadId !== id)) throw new Error('会话不匹配。')
      if (!run.session.threadId && !(frame.type === 'result' && (frame.is_error || frame.subtype !== 'success'))) {
        this.store.bindNativeId(run.session.id, id)
        run.session.threadId = id
      }
    }
    if (frame.type === 'system' && frame.subtype === 'init') this.store.setStatus(run.session.id, run.execution, 'running', null, false)
    if (frame.type === 'result') {
      const usage = dict(frame.usage)
      if (!run.usageRecorded && !frame.is_error && frame.subtype === 'success') {
        const input = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]
          .reduce<number>((sum, value) => sum + (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0), 0)
        const output = Number.isSafeInteger(usage.output_tokens) && (usage.output_tokens as number) > 0 ? usage.output_tokens as number : 0
        this.store.addTokenUsage(run.session.id, input, output)
        if (Number.isSafeInteger(usage.input_tokens) && Number.isSafeInteger(usage.output_tokens)) {
          this.store.recordTokens(run.execution, input + output)
        }
        run.usageRecorded = true
      }
      run.result = !frame.is_error && frame.subtype === 'success' ? 'completed' : 'failed'
      log.info('Claude response received', { sessionId: run.session.id, executionId: run.execution, result: run.result, subtype: string(frame.subtype), isError: frame.is_error === true, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens })
      auditEvent({ category: 'request', agent: 'claude', action: '收到模型响应', sessionId: run.session.id, sessionTitle: run.session.title, executionId: run.execution, details: { result: run.result, subtype: string(frame.subtype), inputTokens: Number(usage.input_tokens) || 0, outputTokens: Number(usage.output_tokens) || 0 } })
      run.denied ||= array(frame.permission_denials).length > 0
      for (const pending of run.approvals.values()) this.messages.commandStatus(pending.view.itemId, 'cancelled')
      run.approvals.clear()
      if (this.cli?.hostApproval) run.child.stdin.end()
    }
    if (frame.type === "assistant") {
      for (const value of array(dict(frame.message).content)) {
        const block = dict(value)
        if (block.type === 'tool_use' && ['Write', 'Edit', 'MultiEdit'].includes(string(block.name))) {
          if (string(block.id)) run.edits.set(string(block.id), dict(block.input))
        }
        if (block.type !== "tool_use" || block.name !== "Bash") continue
        const input = dict(block.input)
        const command = string(input.command)
        const itemId = string(block.id)
        if (itemId && command) {
          run.commands.set(itemId, command)
          log.info("Claude command started", { sessionId: run.session.id, executionId: run.execution, itemId, command, cwd: run.session.cwd })
          auditEvent({ category: 'command', agent: 'claude', action: '命令开始执行', sessionId: run.session.id, sessionTitle: run.session.title, executionId: run.execution, details: { command, cwd: run.session.cwd } })
        }
      }
    } else if (frame.type === "user") {
      const resultInfo = dict(frame.toolUseResult)
      for (const value of array(dict(frame.message).content)) {
        const block = dict(value)
        if (block.type !== "tool_result") continue
        const itemId = string(block.tool_use_id)
        const edit = run.edits.get(itemId)
        if (edit && !block.is_error) {
          const path = string(edit.file_path)
          if (typeof edit.content === 'string') this.changes?.report(run.session.cwd, path, { content: edit.content })
          else for (const part of Array.isArray(edit.edits) ? edit.edits.map(dict) : [edit]) {
            this.changes?.report(run.session.cwd, path, { old: string(part.old_string), replacement: string(part.new_string), all: part.replace_all === true })
          }
        }
        run.edits.delete(itemId)
        if (!run.commands.has(itemId)) continue
        const exitCode = resultInfo.exitCode
        const status = block.is_error === true ? 'failed' : 'completed'
        log.info("Claude command finished", { sessionId: run.session.id, executionId: run.execution, itemId,
          status, exitCode: typeof exitCode === "number" ? exitCode : undefined,
          command: run.commands.get(itemId), cwd: run.session.cwd })
        auditEvent({ category: 'command', agent: 'claude', action: `命令${status}`, sessionId: run.session.id, sessionTitle: run.session.title, executionId: run.execution, details: { status, exitCode: typeof exitCode === 'number' ? exitCode : null, command: run.commands.get(itemId) ?? '', cwd: run.session.cwd } })
        run.commands.delete(itemId)
      }
    }
    this.messages.accept(frame)
    this.changed()
  }

  private finish(run: Run, status: SessionStatus, notice?: string) {
    log.info('Claude request finished', { sessionId: run.session.id, executionId: run.execution, status, elapsedMs: Date.now() - run.startedAt })
    auditEvent({ category: 'request', agent: 'claude', action: '请求结束', sessionId: run.session.id, sessionTitle: run.session.title, executionId: run.execution, details: { status, elapsedMs: Date.now() - run.startedAt } })
    if (run.initialization) clearTimeout(run.initialization.timer)
    this.active = undefined
    if (!this.stopped) void this.changes?.finish(run.session.cwd, run.session.id, run.execution)
    this.messages.finish(status === 'completed')
    this.notices = notice ? [notice] : []
    if (run.denied) this.notices.push('Claude 有操作未获授权。')
    try { this.store.setStatus(run.session.id, run.execution, status, null, true) }
    catch { this.notices.push('未能保存执行状态，请检查本地存储。') }
    this.changed()
  }

  interrupt() {
    const run = this.active
    if (!run || run.interrupting || run.result) throw new Error('当前没有可中断的任务。')
    if (!run.child.kill()) throw new Error('未能终止 Claude，请检查进程状态。')
    run.interrupting = true
    for (const pending of run.approvals.values()) this.messages.commandStatus(pending.view.itemId, 'cancelled')
    run.approvals.clear()
    this.notices = ['正在终止 Claude 进程，等待进程退出。']
    this.changed()
  }

  disconnectForUpdate() {
    if (this.busy) throw new Error('Claude 正在运行。')
    this.detectedAt = 0
    this.cli = undefined
    this.changed()
  }

  stop() {
    this.stopped = true
    if (this.active) {
      const run = this.active
      run.child.kill()
      this.finish(run, 'unknown')
    }
  }
}
