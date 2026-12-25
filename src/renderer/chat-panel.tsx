import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { MAX_PROMPT, type Approval, type ChatExecution, type ChatSnapshot, type SessionStatus, type TimelineItem } from '../shared/chat'
import type { AgentKind } from '../shared/diagnostics'
import { ChatMessage, CopyButton } from './chat-message'
import { DiagnosticsDialog } from './diagnostics-dialog'
import { ForgeMark, Icon } from './icons'
import { openSandboxSettings } from './sandbox-settings'
import { WorkspaceEditor, WorkspacePanel } from './workspace-panel'

const statusLabels: Record<SessionStatus, string> = {
  idle: '就绪', starting: '启动中', running: '执行中', waiting_approval: '等待审批', completed: '已完成',
  failed: '失败', interrupted: '已中断', unknown: '上次执行结果未知',
}
const suggestions = [
  { icon: 'folder', title: '了解项目结构', prompt: '请阅读当前项目，概括目录结构、入口和本地运行方式。先不要修改文件。' },
  { icon: 'code', title: '解释一段代码', prompt: '请帮我解释这段代码的用途、执行流程，以及需要注意的边界情况：\n' },
  { icon: 'checks', title: '制定测试计划', prompt: '请阅读当前项目的测试配置，列出已有覆盖和优先补充的测试。先不要修改文件。' },
] as const
const compactQuery = '(max-width: 760px)'
const names = { codex: 'Codex', claude: 'Claude' }

interface PendingMessage {
  sessionId: string
  previousExecutionId: string | undefined
  previousUserIds: Set<string>
  startedAt: number
  text: string
}

const itemKey = (item: TimelineItem) => JSON.stringify([item.turnId, item.kind === 'diff' ? null : item.id])
const formatTokens = (value: number) => value >= 10_000 ? (value / 10_000).toFixed(2).replace(/\.?0+$/, '') + '\u4e07' : new Intl.NumberFormat().format(value)

function TurnProgress({ startedAt, endedAt, label }: Pick<ChatExecution, 'startedAt' | 'endedAt'> & { label: string }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (endedAt !== null) return
    const timer = setInterval(() => tick(count => count + 1), 250)
    return () => clearInterval(timer)
  }, [endedAt, startedAt])
  const seconds = Math.max(0, Math.floor(((endedAt ?? Date.now()) - startedAt) / 1000))
  const duration = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
  const active = endedAt === null
  return <div data-testid="turn-progress" className={`loading-turn${active ? ' is-active' : ''}`} title="本轮等待与执行耗时，不是模型的内部推理时长">
    <span aria-hidden="true" className="status-dot" />
    <span role="status">{label}</span><span className="turn-duration">{active ? `已用时 ${duration}` : `用时 ${duration}`}</span>
  </div>
}

export function ChatPanel() {
  const [kind, setKind] = useState<AgentKind>(() => localStorage.getItem('agent') === 'claude' ? 'claude' : 'codex')
  const drafts = useRef({ codex: '', claude: '' })
  return <Conversation key={kind} kind={kind} initialDraft={drafts.current[kind]} switchAgent={(next, draft) => {
    drafts.current[kind] = draft
    localStorage.setItem('agent', next)
    setKind(next)
  }} />
}

function Conversation({ kind, initialDraft, switchAgent }: {
  kind: AgentKind; initialDraft: string; switchAgent: (next: AgentKind, draft: string) => void
}) {
  const api = window.forgeDesk[kind]
  const name = names[kind]
  const [view, setView] = useState<ChatSnapshot | null>(null)
  const [pollError, setPollError] = useState(false)
  const [error, setError] = useState('')
  const [documentBusy, setDocumentBusy] = useState(false)
  const [openingTerminal, setOpeningTerminal] = useState(false)
  const [turnBusy, setTurnBusy] = useState(false)
  const [pending, setPending] = useState<PendingMessage | null>(null)
  const submitting = useRef(false)
  const [decisionBusy, setDecisionBusy] = useState<string | null>(null)
  const [interruptBusy, setInterruptBusy] = useState(false)
  const [prompt, setPrompt] = useState(initialDraft)
  const [model, setModel] = useState(() => localStorage.getItem(`${kind}-model`) ?? '')
  const [effort, setEffort] = useState(() => localStorage.getItem(`${kind}-effort`) ?? '')
  const [approvalMode, setApprovalMode] = useState(() => localStorage.getItem(`${kind}-approval-mode`) ?? 'default')
  const [sessionQuery, setSessionQuery] = useState('')
  const [pendingDelete, setPendingDelete] = useState<{ id: string; title: string } | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameTitle, setRenameTitle] = useState('')
  const [compact, setCompact] = useState(() => matchMedia(compactQuery).matches)
  const [wideSidebar, setWideSidebar] = useState(true)
  const [workspaceVisible, setWorkspaceVisible] = useState(() => localStorage.getItem('workspace-panel') === 'open')
  const [centerPane, setCenterPane] = useState<'chat' | 'editor'>('chat')
  const [openedFile, setOpenedFile] = useState('')
  const [sidebarSessionHeight, setSidebarSessionHeight] = useState(() => {
    const stored = Number(localStorage.getItem('sidebar-session-height'))
    return Number.isFinite(stored) && stored >= 25 && stored <= 75 ? stored : 52
  })
  const [compactSidebar, setCompactSidebar] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const stored = Number(localStorage.getItem('sidebar-width'))
    return Number.isFinite(stored) && stored >= 210 && stored <= 440 ? stored : 260
  })
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const timeline = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const sidebar = useRef<HTMLElement>(null)
  const sidebarSplitArea = useRef<HTMLDivElement>(null)
  const sidebarTrigger = useRef<HTMLButtonElement>(null)
  const deleteDialog = useRef<HTMLDialogElement>(null)
  const follow = useRef(true)
  const sidebarVisible = compact ? compactSidebar : wideSidebar
  const maxSidebarWidth = Math.max(210, Math.min(440, window.innerWidth - 360))
  useEffect(() => { localStorage.setItem('sidebar-width', String(sidebarWidth)) }, [sidebarWidth])
  useEffect(() => { localStorage.setItem('workspace-panel', workspaceVisible ? 'open' : 'closed') }, [workspaceVisible])
  useEffect(() => { localStorage.setItem('sidebar-session-height', String(sidebarSessionHeight)) }, [sidebarSessionHeight])
  const resizeSidebarSplit = (clientY: number) => {
    const bounds = sidebarSplitArea.current?.getBoundingClientRect()
    if (!bounds || bounds.height <= 0) return
    setSidebarSessionHeight(Math.max(25, Math.min(75, (clientY - bounds.top) / bounds.height * 100)))
  }
  const resizeSidebarSplitByKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    setSidebarSessionHeight(height => Math.max(25, Math.min(75, height + (event.key === 'ArrowDown' ? 3 : -3))))
  }
  const resizeSidebar = (width: number) => setSidebarWidth(Math.max(210, Math.min(maxSidebarWidth, width)))
  const resizeByKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    resizeSidebar(sidebarWidth + (event.key === 'ArrowRight' ? 12 : -12))
  }
  const selected = view?.sessions.find(({ id }) => id === view.selectedId)
  const workspaceName = selected?.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || selected?.cwd
  const connected = !!selected && !!view?.connected
  const blocked = !view || view.busy || documentBusy || turnBusy || pollError
  const interruptible = !!view?.canInterrupt
  const approvals = view?.approvals ?? []
  const commandKeys = new Set((view?.items ?? []).filter(item => item.kind === 'command').map(itemKey))
  const commandApprovals = new Map<string, Approval[]>()
  const otherApprovals: Approval[] = []
  for (const approval of approvals) {
    const key = JSON.stringify([approval.turnId, approval.itemId])
    if (approval.kind === 'command' && commandKeys.has(key)) {
      const entries = commandApprovals.get(key) ?? []
      entries.push(approval)
      commandApprovals.set(key, entries)
    } else otherApprovals.push(approval)
  }
  const sandboxUpdate = kind === 'codex' && view?.sandbox === 'updateRequired'
  const items = view?.items ?? []
  const currentPending = pending?.sessionId === selected?.id ? pending : null
  const needsEcho = !!currentPending && !items.some(item => item.kind === 'user' && !currentPending.previousUserIds.has(itemKey(item)))
  const execution = view?.execution
  const awaitingStart = !!currentPending && currentPending.previousExecutionId === execution?.id
  const timing = awaitingStart ? { startedAt: currentPending.startedAt, endedAt: null } : execution
  const activeTurn = timing?.endedAt === null
  const recentItems = needsEcho ? [] : items.slice(items.findLastIndex(item => item.kind === 'user') + 1)
  const turnLabel = !activeTurn ? (execution ? statusLabels[execution.status] : '')
    : interruptBusy ? '正在请求中断…'
    : approvals.length ? '等待审批'
    : awaitingStart ? '正在提交…'
    : recentItems.some(item => item.status === 'inProgress' && (item.kind === 'command' || item.kind === 'tool' || item.kind === 'files')) ? '正在执行工具…'
    : recentItems.some(item => item.kind === 'agent') ? '正在回复…'
    : recentItems.some(item => item.kind === 'reasoningSummary' && item.status === 'inProgress') ? '正在推理…'
    : execution?.status === 'starting' ? '正在启动…' : '正在等待回复…'
  const showProgress = !!timing && (activeTurn || (!documentBusy && execution?.status !== 'unknown'))
  const hasTimeline = !!items.length || needsEcho || !!approvals.length
  const visibleSessions = (view?.sessions ?? []).filter(session =>
    `${session.title} ${session.cwd}`.toLocaleLowerCase().includes(sessionQuery.trim().toLocaleLowerCase()))

  useEffect(() => {
    const available = view?.models ?? []
    if (!available.length) return
    const chosen = available.find(item => item.id === model) ?? available[0]
    if (!chosen) return
    if (chosen.id !== model) { setModel(chosen.id); localStorage.setItem(`${kind}-model`, chosen.id) }
    if (!chosen.efforts.includes(effort)) { setEffort(chosen.defaultEffort); localStorage.setItem(`${kind}-effort`, chosen.defaultEffort) }
  }, [view?.models, model, effort, kind])

  useEffect(() => {
    const media = matchMedia(compactQuery)
    const onChange = () => { setCompact(media.matches); setCompactSidebar(false) }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    let stopped = false
    let revision: number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await api.snapshot(revision)
        if (stopped) return
        if (next) { revision = next.revision; setView(current => current && current.revision >= next.revision ? current : next) }
        setPollError(false)
      } catch { if (!stopped) setPollError(true) }
      if (!stopped) timer = setTimeout(() => void poll(), 180)
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [])

  useLayoutEffect(() => {
    const el = timeline.current
    if (!el || !hasTimeline) return
    const pin = () => { if (follow.current) el.scrollTop = el.scrollHeight }
    pin()
    const observer = new ResizeObserver(pin)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [hasTimeline])

  useLayoutEffect(() => {
    const el = timeline.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [view?.revision, needsEcho, showProgress])

  useEffect(() => {
    if (currentPending && !turnBusy && !needsEcho) setPending(current => current === currentPending ? null : current)
  }, [currentPending, turnBusy, needsEcho])

  useLayoutEffect(() => {
    if (compact && compactSidebar) sidebar.current?.querySelector('button')?.focus()
  }, [compact, compactSidebar])

  function jumpToLatest() {
    follow.current = true
    setAwayFromLatest(false)
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight
  }

  function toggleSidebar(visible: boolean) {
    if (compact) setCompactSidebar(visible)
    else setWideSidebar(visible)
    if (!visible) requestAnimationFrame(() => sidebarTrigger.current?.focus())
  }

  async function perform(operation: () => Promise<void>, fallback: string) {
    setError('')
    try { await operation(); return true }
    catch (problem) {
      const message = problem instanceof Error ? problem.message.split('Error: ').at(-1) : ''
      setError(message && (/^[\p{Script=Han}]/u.test(message) || message.startsWith(name + ' ')) && !message.includes('\n') ? message : fallback)
      return false
    }
  }

  function approvalCard(approval: Approval) {
    return <section key={approval.token} aria-label={`${name} 审批`} className="approval-card">
      <header><Icon name="shield" /><h2>{approval.kind === 'command' ? '请求执行命令' : '请求变更文件'}</h2>
        <CopyButton text={approval.detail} label={approval.kind === 'command' ? '复制命令' : '复制变更内容'} />
      </header>
      {approval.reason && <p className="message-text">{approval.reason}</p>}
      <pre><code>{approval.detail || `${name} 尚未提供可审核的操作内容。`}</code></pre>
      <p className="approval-path">工作目录：{approval.cwd}</p>
      {!approval.canAccept && <p className="approval-hint">当前不能批准此请求，可拒绝或取消。</p>}
      <div className="approval-actions">
        {([['decline', '拒绝'], ['cancel', '取消请求'], ['accept', '仅本次批准']] as const).map(([decision, label]) => <button type="button" key={decision} className={decision === 'accept' ? 'approve-button' : 'quiet-button'}
          disabled={pollError || decisionBusy !== null || (decision === 'accept' && !approval.canAccept)} onClick={async () => {
            setDecisionBusy(approval.token)
            try { await perform(() => api.decide(approval.token, decision), '审批未提交，请检查当前任务状态。') }
            finally { setDecisionBusy(null) }
          }}>{label}</button>)}
      </div>
    </section>
  }

  async function open(id?: string) {
    if (blocked) return
    setDocumentBusy(true)
    try {
      const ok = await perform(async () => {
        if (id) await api.resume(id)
        else await api.create()
        // Read the active workspace before enabling send; cancelling the picker keeps the previous ID.
        const next = await api.snapshot()
        if (!next) return
        setView(next)
        if (!id && next.selectedId === view?.selectedId) return
        if (next.selectedId !== view?.selectedId) setPending(null)
        jumpToLatest()
        setCompactSidebar(false)
        requestAnimationFrame(() => composer.current?.focus())
      }, `无法打开 ${name} 会话，请检查本机 CLI 和工作目录。`)
      if (!ok && compact) toggleSidebar(false)
    } finally { setDocumentBusy(false) }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    const text = prompt.trim()
    if (!selected || !connected || blocked || !text || submitting.current) return
    submitting.current = true
    setPending({ sessionId: selected.id, previousExecutionId: execution?.id,
      previousUserIds: new Set(items.filter(item => item.kind === 'user').map(itemKey)), startedAt: Date.now(), text })
    setPrompt('')
    setTurnBusy(true)
    composer.current?.focus()
    jumpToLatest()
    try {
      if (!await perform(() => api.send(text, { model, effort, ...(approvalMode !== 'default' ? { approvalMode: approvalMode as import('../shared/chat').ApprovalMode } : {}) }), '无法确认任务已提交，请先检查执行状态。')) {
        setPending(null)
        setPrompt(prompt)
      }
      const next = await api.snapshot().catch(() => null)
      if (next) setView(current => current && current.revision > next.revision ? current : next)
    } finally { submitting.current = false; setTurnBusy(false) }
  }

  function composerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    if (connected && !blocked && prompt.trim()) event.currentTarget.form?.requestSubmit()
  }

  async function interrupt() {
    setInterruptBusy(true)
    try { await perform(() => api.interrupt(), '未能确认中断请求，请检查任务状态。') }
    finally { setInterruptBusy(false) }
  }

  async function refreshSessions() {
    const next = await api.snapshot()
    if (next) setView(current => current && current.revision >= next.revision ? current : next)
  }

  async function deleteSession(id: string) {
    if (blocked) return
    setDocumentBusy(true)
    try {
      const ok = await perform(() => api.deleteSession(id), '无法删除会话。')
      if (!ok) {
        if (compact) toggleSidebar(false)
        return
      }
      if (id === selected?.id) jumpToLatest()
      await refreshSessions().catch(() => setPollError(true))
      sidebar.current?.querySelector<HTMLInputElement>('.session-search')?.focus()
    } finally { setDocumentBusy(false) }
  }

  async function saveSessionTitle(id: string) {
    const title = renameTitle.trim()
    if (!title || title.length > 80) { setError('标题需为 1 到 80 个字符。'); return }
    if (await perform(async () => { await api.renameSession(id, title); await refreshSessions() }, '无法重命名会话。')) setRenamingId(null)
  }

  const newSession = () => void open()
  const reconnect = () => { if (selected) void open(selected.id) }

  return <div className="app-shell" data-agent={kind}>
    {sidebarVisible && <aside id="session-sidebar" ref={sidebar} className={`sidebar${compact ? ' sidebar-drawer' : ''}`} style={!compact ? { width: sidebarWidth } : undefined} aria-label="会话侧栏" onKeyDown={(event) => {
      if (compact && event.key === 'Escape' && !(event.target as HTMLElement).closest('dialog')) toggleSidebar(false)
    }}>
      <div className="sidebar-brand">
        <span className="brand-mark"><ForgeMark /></span><strong>ForgeDesk</strong>
        <button type="button" className="icon-button" aria-label="收起侧栏" title="收起侧栏" onClick={() => toggleSidebar(false)}><Icon name={compact ? 'close' : 'panel'} /></button>
      </div>
      <button type="button" className="new-session" disabled={blocked} onClick={newSession}><Icon name="plus" /><span>新建会话</span></button>
      <div ref={sidebarSplitArea} className="sidebar-content-split">
      <nav className="session-history" style={workspaceVisible ? { flexBasis: `${sidebarSessionHeight}%` } : undefined} aria-label="历史会话">
        <h2>历史会话</h2>
        <input className="session-search" type="search" aria-label="搜索会话" placeholder="搜索标题或目录" value={sessionQuery} onChange={event => setSessionQuery(event.target.value)} />
        {visibleSessions.length ? <ul>{visibleSessions.map((session) => <li key={session.id} className="session-row">
          {renamingId === session.id ? <form className="session-rename" onSubmit={event => { event.preventDefault(); void saveSessionTitle(session.id) }}>
            <input aria-label="会话标题" maxLength={80} value={renameTitle} onChange={event => setRenameTitle(event.target.value)} autoFocus />
            <button type="button" className="icon-button rename-action" disabled={blocked} aria-label="Cancel rename" title="Cancel" onClick={() => setRenamingId(null)}>&#x00D7;</button>
            <button type="submit" className="icon-button rename-action rename-save" disabled={blocked} aria-label="Save title" title="Save">&#x2713;</button>
          </form> : <>
            <button type="button" className="session-open" aria-current={session.id === selected?.id ? 'true' : undefined} title={session.cwd} disabled={blocked}
              onClick={() => void open(session.id)}>
              <Icon name="chat" size={16} /><span>{session.title}</span>
            </button>
            <div className="session-actions">
              <button type="button" className="icon-button" aria-label={`重命名 ${session.title}`} title="重命名" disabled={blocked}
                onClick={() => { setRenameTitle(session.title); setRenamingId(session.id) }}>✎</button>
              <button type="button" className="icon-button session-delete" aria-label={`删除会话：${session.title}`} title="删除会话" disabled={blocked}
                onClick={() => { setPendingDelete(session); deleteDialog.current?.showModal() }}><Icon name="trash" size={16} /></button>
            </div>
          </>}
        </li>)}</ul> : <p>{view ? (sessionQuery ? '没有匹配的会话' : '还没有会话') : '正在载入…'}</p>}
      </nav>
      {workspaceVisible && <div className="sidebar-horizontal-resizer" role="separator" aria-orientation="horizontal" aria-label="Resize sessions and workspace" aria-valuemin={25} aria-valuemax={75} aria-valuenow={Math.round(sidebarSessionHeight)} tabIndex={0}
        onKeyDown={resizeSidebarSplitByKeyboard}
        onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId) }}
        onPointerMove={event => { if (event.buttons === 1) resizeSidebarSplit(event.clientY) }} />}
      {workspaceVisible && <WorkspacePanel api={api.workspace} cwd={selected?.cwd} sidebarMode sidebarBasis={100 - sidebarSessionHeight} onFileChange={path => { setOpenedFile(path); if (path) setCenterPane('editor') }} />}
      </div>
      <div className="sidebar-footer"><DiagnosticsDialog /></div>
    </aside>}
    {!compact && sidebarVisible && <div className="sidebar-resizer" role="separator" aria-orientation="vertical"
      aria-label="Resize sidebar width" aria-valuemin={210} aria-valuemax={maxSidebarWidth} aria-valuenow={sidebarWidth}
      tabIndex={0} onKeyDown={resizeByKeyboard}
      onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId) }}
      onPointerMove={event => { if (event.buttons === 1) resizeSidebar(event.clientX) }} />}
    {compact && sidebarVisible && <button type="button" className="sidebar-shade" tabIndex={-1} aria-label="关闭侧栏" onClick={() => toggleSidebar(false)} />}

    <dialog ref={deleteDialog} className="delete-dialog" aria-labelledby="delete-session-title" aria-describedby="delete-session-description" onClose={() => setPendingDelete(null)}>
      <header className="dialog-header"><h2 id="delete-session-title">删除会话？</h2></header>
      <div id="delete-session-description" className="dialog-body">
        <p>将从 ForgeDesk 中删除「{pendingDelete?.title}」。此操作不可撤销，但不会删除 {name} CLI 的原生历史。</p>
      </div>
      <footer className="dialog-footer">
        <button type="button" className="quiet-button" onClick={() => deleteDialog.current?.close()}>取消</button>
        <button type="button" className="danger-button" disabled={blocked || !pendingDelete} onClick={() => {
          if (!pendingDelete) return
          deleteDialog.current?.close()
          void deleteSession(pendingDelete.id)
        }}>删除</button>
      </footer>
    </dialog>

    <main className="chat-shell" aria-label={name + ' 会话'} inert={compact && sidebarVisible}>
      <header className="chat-header">
        {!sidebarVisible && <button ref={sidebarTrigger} type="button" className="icon-button open-sidebar" aria-label="展开侧栏" aria-expanded={false} onClick={() => toggleSidebar(true)}><Icon name="panel" /></button>}
        <div className="chat-heading">
          <div className="chat-heading-line"><h1 className="agent-switch" aria-label={name}>
            <select aria-label="切换助手" value={kind} disabled={blocked || interruptBusy || !!decisionBusy}
              onChange={event => switchAgent(event.target.value === 'claude' ? 'claude' : 'codex', prompt)}>
              <option value="codex">Codex</option><option value="claude">Claude</option>
            </select><Icon name="chevron" size={14} />
          </h1>{selected && <><span aria-hidden="true" className="header-separator">/</span><span className="chat-title" title={selected.cwd}>{selected.title}</span></>}</div>
        </div>
        {selected ? <div role="status" className={`status-pill${connected ? ' is-connected' : ''}${selected.status === 'waiting_approval' ? ' needs-approval' : ''}`} title={connected ? (kind === 'claude' ? '使用本机 Claude Code，发送时启动' : '已连接本机 Codex') : '未连接'}>
          <span className="status-dot" /><span data-testid={kind + '-status'}>{statusLabels[selected.status]}</span>
        </div> : <div className="status-pill"><span className="status-dot" />本地工作台</div>}
        <button type="button" className="icon-button" aria-label="在工作目录打开终端" disabled={!selected || documentBusy || pollError || openingTerminal}
          title={selected ? `在工作目录打开终端：${selected.cwd}` : '请先选择工作目录'} onClick={async () => {
            setOpeningTerminal(true)
            try { await perform(api.workspace.openTerminal, '无法打开终端，请检查工作目录和 PowerShell 是否可用。') }
            finally { setOpeningTerminal(false) }
          }}><Icon name="terminal" /></button>
        <button type="button" className={`icon-button workspace-toggle${workspaceVisible ? ' is-active' : ''}`} aria-label={workspaceVisible ? '隐藏工作区侧栏' : '显示工作区侧栏'} aria-pressed={workspaceVisible} title='工作区文件与 Git' onClick={() => setWorkspaceVisible(open => !open)}><span aria-hidden="true">▤</span></button>
      </header>

      <nav className="center-tabs" aria-label="Main area tabs">
        <button type="button" className={centerPane === 'chat' ? 'is-active' : ''} aria-current={centerPane === 'chat' ? 'page' : undefined} onClick={() => setCenterPane('chat')}>{'\u5bf9\u8bdd'}</button>
        {openedFile && <button type="button" className={centerPane === 'editor' ? 'is-active' : ''} aria-current={centerPane === 'editor' ? 'page' : undefined} onClick={() => setCenterPane('editor')} title={openedFile}>{openedFile.split(/[\\/]/).pop()}</button>}
      </nav>

      {centerPane === 'editor' && openedFile ? <div className="workspace-center"><WorkspaceEditor key={`${selected?.id}:${openedFile}`} api={api.workspace} path={openedFile} /></div> : null}
      <div className={`conversation-body${centerPane === 'editor' && openedFile ? ' is-hidden' : ''}`}>
        <div ref={timeline} className={`conversation-scroll${hasTimeline ? '' : ' is-empty'}`} data-testid={kind + '-timeline'} onScroll={(event) => {
          const el = event.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64
          setAwayFromLatest(!follow.current)
        }}>
          {hasTimeline ? <div className="message-stream">
            {view?.limitedHistory && <p className="history-limit">仅展示最近的会话记录</p>}
            {items.map(item => <ChatMessage name={name} key={itemKey(item)} item={item} approval={commandApprovals.get(itemKey(item))?.map(approvalCard)} />)}
            {needsEcho && <article aria-label="你的消息" className="user-message"><div className="message-text">{currentPending.text}</div></article>}
            {otherApprovals.map(approvalCard)}
          </div> : <section className="welcome">
            <span className="welcome-mark"><ForgeMark size={30} /></span>
            <h2>想从哪里开始？</h2>
            <p>{selected ? `暂无可显示的记录。告诉 ${name} 你想完成什么。` : `和 ${name} 一起读代码、解决问题或推进手头的项目。`}</p>
            <div className="suggestions" aria-label="示例任务">{suggestions.map(({ icon, title, prompt: example }) =>
              <button key={title} type="button" className="suggestion" disabled={turnBusy} onClick={() => { setPrompt(example); composer.current?.focus() }}>
                <Icon name={icon} size={17} /><span>{title}</span><Icon name="arrowUpRight" size={13} />
              </button>)}</div>
          </section>}
        </div>
        {hasTimeline && awayFromLatest && <button type="button" className="icon-button jump-latest" onClick={jumpToLatest} aria-label="跳到最新消息" title="跳到最新消息"><Icon name="arrowDown" /></button>}
      </div>

      <footer className="composer-dock" style={centerPane === 'editor' && openedFile ? { display: 'none' } : undefined}>
        <div className="composer-inner">
          {pollError && <p role="alert" className="chat-notice error-text">无法读取本地会话状态。</p>}
          {error && !(sandboxUpdate && error.startsWith('Codex 沙箱需要更新')) && <p role="alert" className="chat-notice error-text">{error}</p>}
          {sandboxUpdate && <div className="sandbox-notice">
            <p role="status">Codex 沙箱需要更新。更新后可继续发送。</p>
            <button type="button" className="quiet-button" onClick={() => { setError(''); openSandboxSettings() }}>打开沙箱设置</button>
          </div>}
          {!!view?.notices.length && <ul className="chat-notice">{view.notices.map((notice, index) => <li key={index}>{notice}</li>)}</ul>}
          {showProgress && <TurnProgress {...timing} label={turnLabel} />}
          <form className="composer" onSubmit={(event) => void submit(event)}>
            <textarea ref={composer} aria-label="任务内容" placeholder={`给 ${name} 发消息`} rows={1} value={prompt} maxLength={MAX_PROMPT} readOnly={turnBusy} autoFocus
              onChange={(event) => setPrompt(event.target.value)} onKeyDown={composerKey} />
            <div className="composer-toolbar">
              <div className="composer-options">
                {connected ? <span className="workspace-chip" title={selected?.cwd} aria-label={'\u5de5\u4f5c\u76ee\u5f55\uff1a' + (selected?.cwd ?? '')}><Icon name="folder" size={15} /><span>{workspaceName}</span></span>
                  : <button type="button" className="workspace-chip" aria-label={selected ? '\u91cd\u65b0\u8fde\u63a5\u5de5\u4f5c\u76ee\u5f55' : '\u9009\u62e9\u5de5\u4f5c\u76ee\u5f55'} title={selected ? '\u91cd\u65b0\u8fde\u63a5\uff1a' + selected.cwd : '\u9009\u62e9\u5de5\u4f5c\u76ee\u5f55'} disabled={blocked} onClick={selected ? reconnect : newSession}>
                    <Icon name="folder" size={15} /><span>{workspaceName ?? '\u9009\u62e9\u5de5\u4f5c\u533a'}</span>
                  </button>}
                <details className="model-picker" onToggle={event => { if (event.currentTarget.open) document.querySelectorAll<HTMLDetailsElement>('.model-picker[open]').forEach(menu => { if (menu !== event.currentTarget) menu.open = false }) }}>
                  <summary aria-label={'\u6a21\u578b\u548c\u63a8\u7406\u7b49\u7ea7'}>
                    <span>{view?.models.find(item => item.id === model)?.name ?? '\u6a21\u578b'}</span>
                    {!!view?.models.find(item => item.id === model)?.efforts.length && <span className="model-picker-effort">{effort}</span>}
                    <span className="picker-caret" aria-hidden="true">&#8964;</span>
                  </summary>
                  <div className="model-picker-menu">
                    <label>{'\u6a21\u578b'}<select aria-label={'\u6a21\u578b'} value={model} disabled={turnBusy || !view?.models.length} onChange={event => {
                      const next = view?.models.find(item => item.id === event.target.value)
                      setModel(event.target.value); localStorage.setItem(`${kind}-model`, event.target.value)
                      const nextEffort = next?.defaultEffort ?? ''; setEffort(nextEffort); localStorage.setItem(`${kind}-effort`, nextEffort)
                    }}>{(view?.models ?? []).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
                    {!!view?.models.find(item => item.id === model)?.efforts.length && <label>{'\u63a8\u7406\u7b49\u7ea7'}<select aria-label={'\u63a8\u7406\u7b49\u7ea7'} value={effort} disabled={turnBusy} onChange={event => { setEffort(event.target.value); localStorage.setItem(`${kind}-effort`, event.target.value) }}>
                      {(view.models.find(item => item.id === model)?.efforts ?? []).map(level => <option key={level} value={level}>{level}</option>)}
                    </select></label>}
                  </div>
                </details>
                {!!view?.approvalModes.length && <label className="approval-mode"><span className="sr-only">{'\u5ba1\u6279\u6a21\u5f0f'}</span><select aria-label={'\u5ba1\u6279\u6a21\u5f0f'} title={kind === 'codex' ? '\u4e0d\u8bf7\u6c42\u5ba1\u6279\u65f6\u4ecd\u53d7\u5f53\u524d\u6c99\u7bb1\u9650\u5236' : '\u6cbf\u7528 Claude Code \u7684\u539f\u751f\u6743\u9650\u6a21\u5f0f'} value={view.approvalModes.some(mode => mode.value === approvalMode) ? approvalMode : 'default'} disabled={turnBusy} onChange={event => { setApprovalMode(event.target.value); localStorage.setItem(kind + '-approval-mode', event.target.value) }}>
                  {view.approvalModes.map(mode => <option key={mode.value} value={mode.value}>{mode.label}</option>)}
                </select></label>}
                <span className="token-usage" title={`\u5f53\u524d\u4f1a\u8bdd\u7d2f\u8ba1 ${new Intl.NumberFormat().format(view?.tokenUsage.total ?? 0)} Token`}>Token {formatTokens(view?.tokenUsage.total ?? 0)}</span>
              </div>
              {interruptible || interruptBusy ? <button type="button" className="send-button stop-button" aria-label="中断任务" title="中断任务" disabled={interruptBusy || !interruptible || pollError} onClick={() => void interrupt()}><Icon name="stop" size={20} /></button>
                : <button type="submit" className="send-button" aria-label="发送任务" title={connected ? '发送任务' : '请先连接工作目录'} disabled={blocked || !connected || !prompt.trim()}><Icon name="arrowUp" size={20} /></button>}
            </div>
          </form>
          <p className="composer-note">Enter 发送 · Shift + Enter 换行 <span>·</span> {kind === 'claude' ? '沿用本机 Claude Code 的权限设置' : '沿用本机 Codex 的沙箱与审批设置'}</p>
        </div>
      </footer>
    </main>
  </div>
}
