import { useEffect, useRef, useState } from 'react'
import type { ThemeMode } from '../shared/appearance'
import type { ApplicationLogEvent } from '../shared/diagnostics'
import { ForgeMark, Icon } from './icons'
import { applyEditorPreferences, defaultEditorPreferences, editorFonts, readEditorPreferences, type EditorFontId } from './editor-preferences'
import { SandboxSettings, sandboxSettingsEvent } from './sandbox-settings'
import { UpdateSettings, useUpdates } from './update-settings'

type SettingsSection = 'appearance' | 'editor' | 'sandbox' | 'logs' | 'updates'
const themes = [
  { mode: 'light', label: '浅色', icon: 'sun' },
  { mode: 'dark', label: '深色', icon: 'moon' },
  { mode: 'system', label: '跟随系统', icon: 'monitor' },
] as const
const darkQuery = '(prefers-color-scheme: dark)'
const logCategoryNames = { all: '全部', session: '会话', request: '请求响应', command: '命令执行' } as const
const logDetailNames: Record<string, string> = { status: '状态', elapsedMs: '耗时', model: '模型', effort: '推理等级', approvalMode: '审批模式', inputTokens: '输入 Token', outputTokens: '输出 Token', result: '结果', subtype: '响应类型', error: '错误', cwd: '工作目录', command: '命令', exitCode: '退出码', previousTitle: '原名称' }
function formatLogValue(key: string, value: unknown) {
  if (key === 'elapsedMs' && typeof value === 'number') return (value / 1000).toFixed(1) + ' 秒'
  if (key === 'status' || key === 'result') return ({ completed: '成功', failed: '失败', interrupted: '已中断', unknown: '结果未知', running: '运行中', starting: '启动中', waiting_approval: '等待审批', waitingApproval: '等待审批', inProgress: '执行中', declined: '已拒绝', cancelled: '已取消' } as Record<string, string>)[String(value)] ?? String(value)
  return String(value)
}

export function TitleBar() {
  const updates = useUpdates()
  const appearance = window.forgeDesk.appearance
  const sandbox = window.forgeDesk.codexSandbox
  const dialog = useRef<HTMLDialogElement>(null)
  const [mode, setMode] = useState<ThemeMode | null>(null)
  const [dark, setDark] = useState(() => matchMedia(darkQuery).matches)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [section, setSection] = useState<SettingsSection>('appearance')
  const [editorPreferences, setEditorPreferences] = useState(readEditorPreferences)
  const [logs, setLogs] = useState<{ path: string; events: ApplicationLogEvent[] } | null>(null)
  const [logCategory, setLogCategory] = useState<keyof typeof logCategoryNames>('all')
  const [logsBusy, setLogsBusy] = useState(false)
  const [logsError, setLogsError] = useState('')

  async function readLogs() {
    setLogsBusy(true); setLogsError('')
    try { setLogs(await window.forgeDesk.getLogs()) }
    catch { setLogsError('无法读取运行日志。') }
    finally { setLogsBusy(false) }
  }
  async function clearLogs() {
    if (logsBusy || !window.confirm('确定清空全部运行日志吗？此操作无法撤销。')) return
    setLogsBusy(true); setLogsError('')
    try { await window.forgeDesk.clearLogs(); setLogs(await window.forgeDesk.getLogs()) }
    catch { setLogsError('无法清空运行日志。') }
    finally { setLogsBusy(false) }
  }

  async function readMode() {
    try { setMode(await appearance.read()); setError('') }
    catch { setError('无法读取外观设置。') }
  }

  useEffect(() => {
    const media = matchMedia(darkQuery)
    const sync = () => setDark(media.matches)
    media.addEventListener('change', sync)
    sync()
    void readMode()
    applyEditorPreferences()
    return () => media.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    const open = () => {
      setSection('sandbox')
      if (dialog.current && !dialog.current.open) dialog.current.showModal()
    }
    window.addEventListener(sandboxSettingsEvent, open)
    return () => window.removeEventListener(sandboxSettingsEvent, open)
  }, [])

  async function changeTheme(next: ThemeMode) {
    if (busy || !mode || mode === next) return
    setBusy(true); setError('')
    try { setMode(await appearance.set(next)) }
    catch { setError('无法保存外观设置。'); if (dialog.current && !dialog.current.open) dialog.current.showModal() }
    finally { setBusy(false) }
  }

  function updateEditorPreferences(next: typeof editorPreferences) {
    setEditorPreferences(next)
    localStorage.setItem('editor-font', next.font)
    localStorage.setItem('editor-font-size', String(next.size))
    applyEditorPreferences(next)
  }

  const isDark = mode === 'dark' || (mode !== 'light' && dark)
  const alternate = isDark ? 'light' : 'dark'
  const toggleLabel = isDark ? '切换到浅色' : '切换到深色'

  return <>
    <div className="title-bar">
      <div className="title-bar-inner">
        <span className="window-brand"><ForgeMark size={16} />ForgeDesk</span>
        <div className="title-actions">
          {(updates.available || updates.agents.available) && <button type="button" className="update-prompt" aria-haspopup="dialog" onClick={() => {
            setSection('updates')
            dialog.current?.showModal()
            if (!updates.available) requestAnimationFrame(() => dialog.current?.querySelector('.agent-updates')?.scrollIntoView({ block: 'nearest' }))
          }}><Icon name="arrowUp" size={13} />{updates.available ? `发现新版本 v${updates.available}` : 'Agent CLI 有更新'}</button>}
          <button type="button" className="icon-button" aria-label={toggleLabel} title={toggleLabel} disabled={busy || !mode}
            onClick={() => void changeTheme(alternate)}><Icon name={isDark ? 'sun' : 'moon'} size={17} /></button>
          <button type="button" className="icon-button" aria-label="设置" title="设置" aria-haspopup="dialog" onClick={() => {
            setSection('appearance')
            dialog.current?.showModal()
            if (!mode) void readMode()
          }}><Icon name="settings" size={17} /></button>
        </div>
      </div>
    </div>
    <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title">
      <header className="settings-header">
        <div className="settings-heading"><ForgeMark size={34} /><div><h2 id="settings-title">设置</h2><p>自定义 ForgeDesk 的外观和编辑体验</p></div></div>
        <button type="button" className="icon-button" aria-label="关闭设置" title="关闭设置" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          <span className="settings-nav-caption">偏好设置</span>
          <button type="button" className={section === 'appearance' ? 'is-active' : ''} aria-current={section === 'appearance' ? 'page' : undefined} onClick={() => setSection('appearance')}><Icon name="sun" size={16} />外观</button>
          <button type="button" className={section === 'editor' ? 'is-active' : ''} aria-current={section === 'editor' ? 'page' : undefined} onClick={() => setSection('editor')}><Icon name="code" size={16} />代码编辑器</button>
          {sandbox && <button type="button" className={section === 'sandbox' ? 'is-active' : ''} aria-current={section === 'sandbox' ? 'page' : undefined} onClick={() => setSection('sandbox')}><Icon name="shield" size={16} />Codex 沙箱</button>}
          <button type="button" className={section === 'logs' ? 'is-active' : ''} aria-current={section === 'logs' ? 'page' : undefined} onClick={() => { setSection('logs'); if (!logs) void readLogs() }}><Icon name="code" size={16} />运行日志</button>
          <button type="button" className={section === 'updates' ? 'is-active' : ''} aria-current={section === 'updates' ? 'page' : undefined} onClick={() => setSection('updates')}><Icon name="arrowUp" size={16} />软件更新{(updates.available || updates.agents.available) && <span className="update-dot" aria-label="有新版本" />}</button>
        </nav>
        <main className="settings-content">
          {section === 'updates' && <UpdateSettings updates={updates} />}
          {section === 'appearance' && <section className="settings-section" aria-labelledby="appearance-heading">
            <div className="settings-section-title"><h3 id="appearance-heading">外观</h3><p>选择应用窗口的配色方案。</p></div>
            <fieldset className="theme-fieldset" aria-busy={busy}><legend>颜色主题</legend>
              <div className="theme-options">{themes.map(({ mode: option, label, icon }) => <label key={option}>
                <input type="radio" name="theme" value={option} checked={mode === option} disabled={!mode} onChange={() => void changeTheme(option)} />
                <span><Icon name={icon} size={16} />{label}</span>
              </label>)}</div>
            </fieldset>
            {error && <p className="error-text" role="alert">{error}</p>}
          </section>}
          {section === 'editor' && <section className="settings-section" aria-labelledby="editor-heading">
            <div className="settings-section-title"><h3 id="editor-heading">代码编辑器</h3><p>调整工作区文件的代码字体与阅读大小。</p></div>
            <div className="settings-card">
              <label className="settings-control" htmlFor="editor-font"><span><strong>字体</strong><small>选择代码编辑区使用的等宽字体</small></span>
                <select id="editor-font" value={editorPreferences.font} onChange={event => updateEditorPreferences({ ...editorPreferences, font: event.target.value as EditorFontId })}>
                  {editorFonts.map(font => <option key={font.id} value={font.id}>{font.label}</option>)}
                </select>
              </label>
              <div className="settings-control editor-size-control"><label htmlFor="editor-font-size"><strong>字号</strong><small>当前 {editorPreferences.size}px · 范围 10–24px</small></label>
                <div className="editor-size-input"><span aria-hidden="true">A</span><input id="editor-font-size" type="range" min="10" max="24" step="1" value={editorPreferences.size} onChange={event => updateEditorPreferences({ ...editorPreferences, size: Number(event.target.value) })} /><output htmlFor="editor-font-size">{editorPreferences.size}px</output></div>
              </div>
              <div className="editor-preview" aria-label="代码字体预览"><span>预览</span><code>const answer = 42;</code><small>文件编辑器中的字体效果</small></div>
              <button type="button" className="settings-reset" onClick={() => updateEditorPreferences(defaultEditorPreferences)}>恢复默认设置</button>
            </div>
          </section>}
          {section === 'sandbox' && sandbox && <section className="settings-section" aria-labelledby="sandbox-heading"><div className="settings-section-title"><h3 id="sandbox-heading">Codex 沙箱</h3><p>查看和调整 Codex 的本机沙箱配置。</p></div><SandboxSettings api={sandbox} /></section>}
          {section === 'logs' && <section className="settings-section" aria-labelledby="logs-heading"><div className="settings-section-title"><div className="logs-title-row"><div><h3 id="logs-heading">运行日志</h3><p>自动清理 7 天前的记录；也可以随时手动清空。</p></div><div className="logs-actions"><button type="button" className="settings-reset" disabled={logsBusy} onClick={() => void readLogs()}>{logsBusy ? '处理中…' : '刷新'}</button><button type="button" className="settings-reset logs-clear" disabled={logsBusy || !logs?.events.length} onClick={() => void clearLogs()}>清空日志</button></div></div></div>
            {logs?.path && <p className="log-file-path">事件日志：<code>{logs.path}</code></p>}
            {logsError && <p className="error-text" role="alert">{logsError}</p>}
            <div className="log-filters" role="tablist" aria-label="日志类型">
              {(Object.keys(logCategoryNames) as (keyof typeof logCategoryNames)[]).map(category => <button key={category} type="button" role="tab" aria-selected={logCategory === category} className={logCategory === category ? 'is-active' : ''} onClick={() => setLogCategory(category)}>{logCategoryNames[category]}</button>)}
            </div>
            <div className="application-logs" aria-live="polite" aria-busy={logsBusy}>
              {logsBusy && !logs ? <p className="logs-empty">正在读取事件…</p> : null}
              {logs && (logCategory === 'all' ? logs.events : logs.events.filter(event => event.category === logCategory)).map(event => <article className={'log-event log-event-' + event.category} key={event.id}>
                <div className="log-event-heading"><span className="log-category">{logCategoryNames[event.category]}</span><strong>{event.action.replace(/^命令(completed|failed|interrupted|unknown|cancelled|declined)$/, (_, status: string) => '命令' + formatLogValue('status', status))}</strong><time>{new Date(event.time).toLocaleString()}</time></div>
                <div className="log-event-meta">{event.agent && <span>{event.agent === 'codex' ? 'Codex' : 'Claude'}</span>}{event.sessionTitle && <span className="log-session-title" title={event.sessionId}>{event.sessionTitle}</span>}{event.executionId && <span title={event.executionId}>执行 {event.executionId.slice(0, 8)}</span>}</div>
                {event.details && Object.entries(event.details).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([key, value]) => <div className={'log-detail log-detail-' + key} key={key}><span>{logDetailNames[key] ?? key}</span><code>{formatLogValue(key, value)}</code></div>)}
              </article>)}
              {logs && (logCategory === 'all' ? logs.events : logs.events.filter(event => event.category === logCategory)).length === 0 && <p className="logs-empty">{logsBusy ? '正在读取事件…' : '此分类暂无记录。新记录会从当前版本开始保存。'}</p>}
            </div>
          </section>}
        </main>
      </div>
    </dialog>
  </>
}

