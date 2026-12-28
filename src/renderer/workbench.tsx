import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { WorkspaceApi } from '../shared/workspace'
import { Icon } from './icons'
import { WorkspaceEditor } from './workspace-panel'
import type { DiffRequest } from './diff-view'

const TerminalPane = lazy(() => import('./terminal-pane'))
const ComparisonPane = lazy(() => import('./comparison-pane'))

type Tab = { id: string; cwd: string; label: string } & (
  { type: 'file'; path: string; dirty: boolean } | { type: 'shell'; exited: boolean }
  | { type: 'diff'; request: DiffRequest; returnTo: string }
)

const needsConfirmation = (tab: Tab) => tab.type === 'file' ? tab.dirty : tab.type === 'shell' && !tab.exited

export function useWorkbench(api: WorkspaceApi, cwd?: string) {
  const [tabs, setTabs] = useState<Tab[]>([])
  const [selected, select] = useState('chat')
  const counter = useRef(0)
  const strip = useRef<HTMLDivElement>(null)
  const activePane = useRef<HTMLDivElement>(null)
  const local = tabs.filter(tab => tab.cwd === cwd)
  const active = local.some(tab => tab.id === selected) ? selected : 'chat'

  useLayoutEffect(() => {
    strip.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])

  const dirty = tabs.some(tab => tab.type === 'file' && tab.dirty)
  useEffect(() => {
    if (!dirty) return
    const guard = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [dirty])

  const markDirty = useCallback((id: string, dirty: boolean) => {
    setTabs(list => list.map(tab => tab.id === id && tab.type === 'file' ? { ...tab, dirty } : tab))
  }, [])
  const markExited = useCallback((id: string) => {
    setTabs(list => list.map(tab => tab.id === id && tab.type === 'shell' ? { ...tab, exited: true } : tab))
  }, [])

  const open = useCallback((path?: string) => {
    if (!cwd) return
    const existing = tabs.find(tab => tab.cwd === cwd && tab.type === 'file' && tab.path === path)
    if (existing) { select(existing.id); return }
    const id = crypto.randomUUID()
    const tab: Tab = path
      ? { type: 'file', id, cwd, path, label: path.split(/[\\/]/).pop() || path, dirty: false }
      : { type: 'shell', id, cwd, label: `PowerShell ${++counter.current}`, exited: false }
    setTabs(list => [...list, tab])
    select(id)
  }, [tabs, cwd])

  function openDiff(request: DiffRequest) {
    if (!cwd) return
    const existing = local.find(tab => tab.type === 'diff' && tab.request.path === request.path &&
      tab.request.turnId === request.turnId)
    const id = existing?.id ?? crypto.randomUUID()
    const label = (request.turnId ? '本轮对比 · ' : 'Git 对比 · ') + request.path.split('/').pop()
    const tab: Tab = { id, cwd, type: 'diff', label, request,
      returnTo: existing?.type === 'diff' && active === id ? existing.returnTo : active }
    setTabs(list => existing ? list.map(item => item.id === id ? tab : item) : [...list, tab])
    select(id)
  }

  function close(tab: Tab) {
    if (needsConfirmation(tab) && !window.confirm(tab.type === 'file'
      ? `「${tab.path}」尚未保存，确定放弃修改并关闭？`
      : `关闭 ${tab.label} 将结束该终端中运行的进程，确定关闭？`)) return
    if (active === tab.id) {
      const index = local.indexOf(tab)
      select(tab.type === 'diff' ? tab.returnTo : local[index + 1]?.id ?? local[index - 1]?.id ?? 'chat')
    }
    setTabs(list => list.filter(item => item.id !== tab.id))
  }

  const content = <>
    <nav className="center-tabs" aria-label="工作台标签">
      <button type="button" className={active === 'chat' ? 'is-active' : ''} aria-current={active === 'chat' ? 'page' : undefined} onClick={() => select('chat')}><Icon name="chat" size={14} />对话</button>
      <div className="tab-strip" ref={strip}>
        {local.map(tab => <div key={tab.id} className={`work-tab${active === tab.id ? ' is-active' : ''}`}>
          <button type="button" title={tab.type === 'diff' ? tab.request.path : tab.type === 'file' ? tab.path : tab.cwd} aria-current={active === tab.id ? 'page' : undefined} onClick={() => {
            if (active === tab.id) activePane.current?.querySelector('textarea')?.focus()
            else select(tab.id)
          }}>
            <Icon name={tab.type === 'shell' ? 'terminal' : tab.type === 'diff' ? 'panel' : 'code'} size={14} /><span>{tab.label}</span>
            {tab.type === 'file' && tab.dirty && <i aria-label="未保存" title="未保存" />}
            {tab.type === 'shell' && tab.exited && <small>已退出</small>}
          </button>
          <button type="button" className="tab-close" aria-label={`关闭 ${tab.label}`} title="关闭" onClick={() => close(tab)}><Icon name="close" size={14} /></button>
        </div>)}
      </div>
    </nav>
    {tabs.map(tab => <div key={tab.id} ref={active === tab.id ? activePane : undefined} className={`workspace-center${active === tab.id ? '' : ' is-hidden'}`}>
      {tab.type === 'file'
        ? <WorkspaceEditor api={api} path={tab.path} cwd={tab.cwd} id={tab.id} onDirty={markDirty} />
        : tab.type === 'diff' ? <Suspense fallback={<p className="workspace-message">正在打开对比…</p>}>
          <ComparisonPane request={tab.request} />
        </Suspense>
        : <Suspense fallback={<p className="workspace-message">正在打开 PowerShell…</p>}>
          <TerminalPane api={api} cwd={tab.cwd} id={tab.id} active={active === tab.id} onExit={markExited} />
        </Suspense>}
    </div>)}
  </>
  return {
    hasUnsaved: local.some(tab => tab.type === 'file' && tab.dirty),
    closeCleanFiles: (paths: string[]) => setTabs(list => list.filter(tab =>
      tab.cwd !== cwd || tab.type !== 'file' || tab.dirty || !paths.some(path => path.toLowerCase() === tab.path.toLowerCase()))),
    content, open, openDiff, chat: active === 'chat', showChat: () => select('chat'),
    confirmClose: (action: string, root?: string) => !tabs.some(tab => (!root || tab.cwd === root) && needsConfirmation(tab)) ||
      window.confirm(`${action}会关闭相关工作区的标签，未保存的修改将丢失，终端进程也会结束。确定继续？`),
    closeWorkspace: (root: string) => setTabs(list => list.filter(tab => tab.cwd !== root)),
  }
}
