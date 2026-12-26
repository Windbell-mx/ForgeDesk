import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentKind } from '../shared/diagnostics'
import { agentNames, type AgentUpdate } from '../shared/updates'

const kinds = ['codex', 'claude'] as const
const preference = 'auto-check-agent-updates'

export function useAgentUpdates() {
  const [automatic, setAutomatic] = useState(() => localStorage.getItem(preference) === 'on')
  const [results, setResults] = useState<Partial<Record<AgentKind, AgentUpdate>>>({})
  const [busy, setBusy] = useState<AgentKind | 'check'>()
  const pending = useRef(false)

  const run = useCallback(async (operation: AgentKind | 'check') => {
    if (pending.current) return
    pending.current = true
    setBusy(operation)
    try {
      const api = window.forgeDesk.updates
      await Promise.all((operation === 'check' ? kinds : [operation]).map(async kind => {
        const result = await (operation === 'check' ? api.checkAgent(kind) : api.installAgent(kind))
          .catch(() => ({ message: '操作失败，请重新检查。', error: true }))
        setResults(previous => ({ ...previous, [kind]: result }))
      }))
    } finally {
      setBusy(undefined)
      pending.current = false
    }
  }, [])

  useEffect(() => {
    if (!automatic) return
    const check = () => void run('check')
    const start = window.setTimeout(check, 5000)
    const timer = window.setInterval(check, 6 * 60 * 60 * 1000)
    return () => { window.clearTimeout(start); window.clearInterval(timer) }
  }, [automatic, run])

  function toggle(enabled: boolean) {
    localStorage.setItem(preference, enabled ? 'on' : 'off')
    setAutomatic(enabled)
  }
  const available = kinds.some(kind => results[kind]?.available)
  return { busy, results, run, automatic, toggle, available }
}

export function AgentUpdates({ agents }: { agents: ReturnType<typeof useAgentUpdates> }) {
  const { busy, results, run, automatic, toggle } = agents
  return <section className="agent-updates" aria-labelledby="agent-updates-heading">
    <div className="agent-updates-header">
      <h3 id="agent-updates-heading">Agent CLI</h3>
      <button className="settings-reset" type="button" disabled={!!busy} onClick={() => void run('check')}>
        {busy === 'check' ? '正在检查…' : '检查 CLI 更新'}
      </button>
    </div>
    <div className="settings-card update-card">
      {kinds.map(kind => {
        const result = results[kind]
        const installing = busy === kind
        return <div className="settings-control" key={kind}>
          <div>
            <strong>{agentNames[kind]} {result?.current && `v${result.current}`}</strong>
            <small aria-live="polite" className={result?.error ? 'error-text' : ''}>
              {installing ? '正在更新，请勿退出…' : busy === 'check' ? '正在检查…' : !result ? '尚未检查' : <>
                {result.current && (result.npm ? 'npm · ' : '独立安装 · ')}
                {result.latest && `最新 v${result.latest} · `}{result.message}
              </>}
            </small>
          </div>
          {result?.available && result.npm && <button type="button" className="settings-reset agent-install"
            aria-label={`更新 ${agentNames[kind]}`} disabled={!!busy} onClick={() => void run(kind)}>
            {installing ? '更新中…' : '立即更新'}
          </button>}
        </div>
      })}
      <label className="settings-control">
        <span><strong>自动检查 CLI 更新</strong><small>启动后及每 6 小时查询 npm，仅提示，安装前需确认。</small></span>
        <input type="checkbox" aria-label="自动检查 CLI 更新" checked={automatic} onChange={event => toggle(event.target.checked)} />
      </label>
    </div>
  </section>
}
