import { useRef, useState } from 'react'
import type { CliProbe, Diagnostics } from '../shared/diagnostics'
import { Icon } from './icons'

const labels: Record<CliProbe['status'], string> = {
  ready: '可用', missing: '未检测到', unsupported: '启动器不受支持', error: '无法读取版本',
}

export function DiagnosticsDialog() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [data, setData] = useState<Diagnostics>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  async function refresh() {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try { setData(await window.forgeDesk.getDiagnostics()) }
    catch { setData(undefined); setFailed(true) }
    finally { setBusy(false) }
  }

  return <>
    <button type="button" className="diagnostics-trigger" onClick={() => { dialog.current?.showModal(); if (!data) void refresh() }}>
      <span className="local-icon"><Icon name="pulse" size={17} /></span>
      <span><strong>环境诊断</strong><small>本机 CLI 与存储</small></span>
      <Icon name="chevron" size={15} />
    </button>
    <dialog ref={dialog} className="diagnostics-dialog" aria-labelledby="diagnostics-title">
      <header className="dialog-header">
        <div><h2 id="diagnostics-title">环境诊断</h2><p>查看本机存储和 Agent CLI{data ? ` · v${data.appVersion}` : ''}</p></div>
        <button type="button" className="icon-button" aria-label="关闭诊断" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
      </header>
      <div aria-busy={busy} className="dialog-body">
        {failed && <p role="alert" className="error-text">诊断请求失败，请重试。</p>}
        {data && <ul className="diagnostic-list">
          <li><strong>本地数据库</strong><span data-testid="database-status">{data.database.status === 'ready' ? `SQLite · 结构版本 ${data.database.schemaVersion}` : '初始化失败'}</span></li>
          {data.agents.map((agent) => <li key={agent.kind} data-testid={`agent-${agent.kind}`}>
            <strong>{agent.kind === 'codex' ? 'Codex CLI' : 'Claude Code CLI'}</strong>
            <span>{labels[agent.status]}{agent.status === 'ready' && ` · ${agent.version}`}</span>
            {'path' in agent && <code>{agent.path}</code>}
          </li>)}
        </ul>}
      </div>
      <footer className="dialog-footer"><button type="button" disabled={busy} className="quiet-button" onClick={() => void refresh()}>{busy ? '正在检测…' : '重新检测'}</button></footer>
    </dialog>
  </>
}
