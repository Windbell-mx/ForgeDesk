import { useState } from 'react'
import type { CodexSandboxApi, SandboxStatus } from '../shared/chat'

export const sandboxSettingsEvent = 'forgedesk:open-sandbox-settings'
export function openSandboxSettings() { window.dispatchEvent(new Event(sandboxSettingsEvent)) }

const labels: Record<SandboxStatus, string> = {
  ready: '已就绪', notConfigured: '尚未配置', updateRequired: '需要更新', unsupported: '当前 Codex 版本不支持检测',
}

export function SandboxSettings({ api }: { api: CodexSandboxApi }) {
  const [status, setStatus] = useState<SandboxStatus>()
  const [busy, setBusy] = useState<'check' | 'configure'>()
  const [error, setError] = useState('')
  const canConfigure = status === 'notConfigured' || status === 'updateRequired'

  async function run(action: 'check' | 'configure') {
    if (busy) return
    setBusy(action)
    setError('')
    try { setStatus(await api[action]()) }
    catch (problem) {
      const message = problem instanceof Error ? problem.message.split('Error: ').at(-1) : ''
      setError(message && /^[\p{Script=Han}]/u.test(message) && !message.includes('\n')
        ? message : '无法确认沙箱状态，请检查 Codex CLI 或稍后重试。')
    } finally { setBusy(undefined) }
  }

  return <section className="sandbox-settings" aria-labelledby="sandbox-title" aria-busy={!!busy}>
    <div className="sandbox-setting-heading">
      <h3 id="sandbox-title">Codex Windows 沙箱</h3>
      <span role="status">{busy === 'check' ? '正在检测…' : busy === 'configure' ? '等待配置完成…' : status ? labels[status] : '待检测'}</span>
    </div>
    <p>{canConfigure ? '配置时 Windows 可能弹出管理员授权。完成后可返回对话。' : '在发送任务前检测本机沙箱。命令审批仍在对话中进行。'}</p>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="sandbox-setting-actions">
      <button type="button" className="quiet-button" disabled={!!busy} onClick={() => void run('check')}>{status ? '重新检测' : '检测沙箱'}</button>
      {canConfigure && <button type="button" className="approve-button" disabled={!!busy} onClick={() => void run('configure')}>配置沙箱</button>}
    </div>
  </section>
}
