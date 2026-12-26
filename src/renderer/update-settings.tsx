import { useCallback, useEffect, useRef, useState } from 'react'
import { compareVersions } from 'compare-versions'
import { RELEASES_URL } from '../shared/updates'
import { Icon } from './icons'
import { AgentUpdates, useAgentUpdates } from './agent-updates'
import { readReleaseFeed } from './release-feed'

const autoKey = 'auto-check-updates'
const checkInterval = 6 * 60 * 60 * 1000

export function useUpdates() {
  const agents = useAgentUpdates()
  const [automatic, setAutomatic] = useState(() => localStorage.getItem(autoKey) !== 'off')
  const [current, setCurrent] = useState('')
  const [result, setResult] = useState<{ latest: string | null; time: Date }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)

  useEffect(() => {
    void window.forgeDesk.updates.version().then(setCurrent, () => setError('无法读取当前版本，请重启应用。'))
  }, [])

  const check = useCallback(async () => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const feed = await window.forgeDesk.updates.check()
      setResult({ latest: readReleaseFeed(feed), time: new Date() })
    } catch {
      setError('未能获取版本信息，请检查网络或系统代理，稍后重试。')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    if (!automatic || !current) return
    const start = window.setTimeout(check, 3000)
    const timer = window.setInterval(check, checkInterval)
    return () => { window.clearTimeout(start); window.clearInterval(timer) }
  }, [automatic, current, check])

  function toggle(enabled: boolean) {
    localStorage.setItem(autoKey, enabled ? 'on' : 'off')
    setAutomatic(enabled)
  }

  const available = result?.latest && current && compareVersions(result.latest, current) > 0 ? result.latest : null
  return { agents, current, result, available, automatic, toggle, check, busy, error }
}

export function UpdateSettings({ updates }: { updates: ReturnType<typeof useUpdates> }) {
  const { automatic, toggle, current, result, available, busy, check, error } = updates
  const [openFailed, setOpenFailed] = useState(false)
  async function openReleases() {
    setOpenFailed(false)
    try { await window.forgeDesk.updates.openReleases() }
    catch { setOpenFailed(true) }
  }

  let status = '尚未检查更新'
  if (result) status = available ? `发现新版本 v${available}` : result.latest ? '当前已是最新版本' : '官方仓库暂未发布版本'
  if (error) status = error
  if (busy) status = '正在检查更新…'

  return <section className="settings-section" aria-labelledby="updates-heading">
    <div className="settings-section-title">
      <h3 id="updates-heading">软件更新</h3>
      <p>ForgeDesk 更新来自 GitHub（含预发布版），CLI 更新来自 npm。</p>
    </div>
    <div className="settings-card update-card">
      <div className="settings-control">
        <div><strong>ForgeDesk {current && `v${current}`}</strong>
          <small>{result ? `上次成功检查：${result.time.toLocaleString()}` : '当前版本'}</small>
        </div>
        <button type="button" className="settings-reset" disabled={busy || !current} onClick={check}>{busy ? '检查中…' : '检查更新'}</button>
      </div>
      <label className="settings-control">
        <span><strong>自动检查更新</strong><small>启动后检查，运行期间每 6 小时检查一次</small></span>
        <input type="checkbox" aria-label="自动检查更新" checked={automatic} onChange={event => toggle(event.target.checked)} />
      </label>
      <div className="update-result">
        <strong role="status" className={error ? 'error-text' : available ? 'update-available' : ''}>{status}</strong>
        <p>仅提示更新，不会自动安装。请下载便携版 ZIP，按包内的更新说明备份数据并替换程序。</p>
        <button type="button" onClick={openReleases}>{available ? '前往 GitHub 下载' : '查看官方发布页'} <Icon name="arrowUpRight" size={14} /></button>
        {openFailed && <p role="alert">无法打开浏览器，请访问 {RELEASES_URL}</p>}
      </div>
    </div>
    <AgentUpdates agents={updates.agents} />
  </section>
}
