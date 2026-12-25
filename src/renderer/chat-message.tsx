import { useEffect, useState, type ReactNode } from 'react'
import type { TimelineItem } from '../shared/chat'
import { ForgeMark, Icon } from './icons'

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null)
  useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => setResult(null), 1800)
    return () => clearTimeout(timer)
  }, [result])

  if (!text) return null
  const feedback = result?.text === text ? result : null
  return <button type="button" className="copy-button" aria-label={label} title={label} onClick={async () => {
    try { await window.forgeDesk.copyText(text); setResult({ text, ok: true }) }
    catch { setResult({ text, ok: false }) }
  }}>
    <Icon name={feedback?.ok ? 'checks' : 'copy'} size={14} />
    <span aria-live="polite">{feedback ? (feedback.ok ? '已复制' : '复制失败') : '复制'}</span>
  </button>
}

// Keep model output inert. Fenced code is presented as text, not injected as HTML.
function ReplyText({ text }: { text: string }) {
  const blocks: { text: string; language?: string }[] = []
  let lines: string[] = []
  let fence: { marker: string; language: string } | undefined
  const flush = () => {
    if (lines.length) blocks.push({ text: lines.join('\n'), language: fence?.language })
    lines = []
  }
  for (const line of text.split(/\r?\n/)) {
    const delimiter = line.match(/^ {0,3}(`{3,})([\w.+#-]*)\s*$/)
    if (delimiter && !fence) {
      flush()
      fence = { marker: delimiter[1]!, language: delimiter[2] || '代码' }
    } else if (delimiter && fence && !delimiter[2] && delimiter[1]!.length >= fence.marker.length) {
      flush()
      fence = undefined
    } else lines.push(line)
  }
  flush()
  return <>{blocks.map((block, index) => block.language ? <div className="code-block" key={index}>
    <div className="code-caption"><span>{block.language}</span><CopyButton text={block.text} label="复制代码" /></div>
    <pre><code>{block.text}</code></pre>
  </div> : <div className="message-text" key={index}>{block.text}</div>)}</>
}

export function ChatMessage({ item, name, approval }: { item: TimelineItem; name: string; approval?: ReactNode }) {
  if (item.kind === 'user') return <article aria-label="你的消息" className="user-message"><div className="message-text">{item.text}</div></article>
  if (item.kind === 'agent') return <article aria-label={name + ' 回复'} className="agent-message">
    <div className="agent-message-heading"><span className="agent-mark"><ForgeMark size={15} /></span><h2>{name}</h2></div>
    <div className="agent-content">
      {item.text ? <ReplyText text={item.text} /> : item.status === 'inProgress' && <span className="muted">正在回复…</span>}
    </div>
  </article>
  if (item.kind === 'reasoningSummary') return <details className="tool-event reasoning-summary">
    <summary><Icon name="checks" size={16} /><span>推理摘要</span><Icon name="chevron" size={14} /></summary>
    <div className="reasoning-content"><ReplyText text={item.text} /></div>
  </details>
  if (item.kind === 'command') {
    const { line, cwd, exitCode } = item.command ?? {}
    const status = ({ starting: '已批准，等待执行', inProgress: '执行中', waitingApproval: '等待审批', completed: '已完成', failed: '失败',
      declined: '已拒绝', cancelled: '已取消', unknown: '结果未知' } as Record<string, string>)[item.status ?? '']
    if (approval) return <div className="command-approval">{approval}</div>
    return <details className="tool-event command-event" data-testid="command-event" open={item.status === 'inProgress' ? true : undefined}>
      <summary><Icon name="terminal" size={16} /><span title={line || item.title}>{line || item.title}</span>{status && <small>{status}</small>}<Icon name="chevron" size={14} /></summary>
      <div className="code-caption">命令<CopyButton text={line ?? ''} label="复制命令" /></div>
      <pre><code>{line || 'CLI 未提供命令原文。'}</code></pre>
      {cwd && <div className="code-caption">工作目录：{cwd}</div>}
      {exitCode !== undefined && <div className="code-caption">退出码：{exitCode}</div>}
      <div className="code-caption">输出<CopyButton text={item.text} label="复制输出" /></div>
      <pre aria-live="off">{item.text || (item.status === 'inProgress' || item.status === 'starting' ? '等待 CLI 输出…' : '没有输出。')}</pre>
    </details>
  }
  const icon = item.kind === 'files' || item.kind === 'diff' ? 'code' : 'checks'
  const status = item.status === 'inProgress' ? '进行中' : item.status === 'failed' ? '失败' : undefined
  return <details className="tool-event">
    <summary><Icon name={icon} size={16} /><span title={item.title}>{item.title}</span>{status && <small>{status}</small>}<Icon name="chevron" size={14} /></summary>
    {item.text && <div className="code-caption">内容<CopyButton text={item.text} label="复制内容" /></div>}
    <pre>{item.text || '没有额外输出。'}</pre>
  </details>
}
