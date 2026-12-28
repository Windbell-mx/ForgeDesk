import Markdown, { defaultUrlTransform } from 'react-markdown'
import { FileLink, linkText, MarkdownImage } from './file-links'
import { DiffView } from './diff-view'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { memo, useEffect, useState, type ReactNode } from 'react'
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

function codeText(node: { value?: unknown; children?: unknown[] }): string {
  return typeof node.value === 'string' ? node.value : (node.children ?? []).map(child => codeText(child as typeof node)).join('')
}

export const ReplyText = memo(function ReplyText({ text }: { text: string }) {
  return <div className="markdown"><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} skipHtml
    urlTransform={value => /^[a-z]:[\\/]/i.test(value) ? value : defaultUrlTransform(value)} components={{
    p: ({ children }) => <p>{linkText(children)}</p>,
    li: ({ children, className, id }) => <li id={id} className={className}>{linkText(children)}</li>,
    code: ({ className, children }) => <code className={className}>{className || String(children).includes('\n') ? children : linkText(children)}</code>,
    pre({ node, children }) {
      const code = node?.children[0]
      const language = code?.type === 'element' ? String(code.properties.className).match(/language-([\w.+#-]+)/)?.[1] : undefined
      const content = node ? codeText(node).replace(/\n$/, '') : ''
      return <div className="code-block"><div className="code-caption"><span>{language || '代码'}</span>
        <CopyButton text={content} label="复制代码" /></div><pre>{children}</pre></div>
    },
    table: ({ children }) => <div className="table-scroll"><table>{children}</table></div>,
    a: ({ href, children, id }) => <span id={id}><FileLink path={href ?? ''}>{children}</FileLink></span>,
    img: ({ alt, src }) => <MarkdownImage alt={alt} src={typeof src === 'string' ? src : undefined} />,
  }}>{text}</Markdown></div>
})

const pad = (value: number) => String(value).padStart(2, '0')

function MessageTime({ timestamp, turnEndFallback }: Pick<TimelineItem, 'timestamp' | 'turnEndFallback'>) {
  if (timestamp === undefined) return null
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return null
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const time = `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  const title = `${turnEndFallback ? '本轮结束时间 ' : ''}${time}:${pad(date.getSeconds())}`
  return <time className="message-time" dateTime={date.toISOString()} title={title}>{time}</time>
}

export function UserMessage({ text, timestamp, edit }: Pick<TimelineItem, 'text' | 'timestamp'> & { edit?: () => void }) {
  return <article aria-label="你的消息" className="user-message">
    <div className="message-text">{text}</div>
    <div className="user-meta">{edit && <button className="message-action" onClick={edit}>编辑并重发</button>}
      <MessageTime timestamp={timestamp} /></div>
  </article>
}

export const ChatMessage = memo(function ChatMessage({ item, name, approval, edit, regenerate }: { item: TimelineItem; name: string; approval?: ReactNode; edit?: () => void; regenerate?: () => void }) {
  if (item.kind === 'user') return <UserMessage text={item.text} timestamp={item.timestamp} edit={edit} />
  if (item.kind === 'agent') return <article aria-label={name + ' 回复'} className="agent-message">
    <div className="agent-message-heading"><ForgeMark size={24} /><h2>{name}</h2>
      <MessageTime timestamp={item.timestamp} turnEndFallback={item.turnEndFallback} />
    </div>
    <div className="agent-content">
      {item.text ? <ReplyText text={item.text} /> : item.status === 'inProgress' && <span className="muted">正在回复…</span>}
    </div>
    {regenerate && <button className="message-action" onClick={regenerate}>↻ 重新生成</button>}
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
    {item.kind === 'diff' || item.kind === 'files' ? <DiffView text={item.text} /> : <pre>{item.text || '没有额外输出。'}</pre>}
  </details>
})
