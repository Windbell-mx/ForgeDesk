import { createContext, useContext, useState, type ReactNode } from 'react'
import type { WorkspaceApi } from '../shared/workspace'

export const FileContext = createContext<{ cwd: string; open: (path: string) => void; api?: WorkspaceApi } | null>(null)

export function workspacePath(value: string, cwd: string) {
  let path: string
  try { path = decodeURIComponent(value).replace(/\\/g, '/').replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, '') }
  catch { return }
  const root = cwd.replace(/\\/g, '/').replace(/\/?$/, '/')
  if (path.toLowerCase().startsWith(root.toLowerCase())) path = path.slice(root.length)
  path = path.replace(/^\.\//, '')
  if (!path || /[:?#\0]/.test(path) || path.split('/').some(part => !part || part === '..' || part === '.')) return
  return path
}

export function FileLink({ path, children }: { path: string; children: ReactNode }) {
  const context = useContext(FileContext)
  if (/^https?:\/\//i.test(path)) return <button className="markdown-link" title={path}
    onClick={() => void context?.api?.openLink(path).catch(() => window.alert('链接无法打开。'))}>{children} ↗</button>
  if (path.startsWith('#')) return <button className="markdown-link" onClick={event => {
    const section = event.currentTarget.closest('.markdown')
    section?.querySelector('#' + CSS.escape(path.slice(1)))?.scrollIntoView({ block: 'center' })
  }}>{children}</button>
  const relative = context && workspacePath(path, context.cwd)
  return relative && context ? <button className="markdown-link" title={'打开 ' + relative} onClick={() => context.open(relative)}>{children}</button> : <>{children}</>
}

export function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const context = useContext(FileContext)
  const [url, setUrl] = useState('')
  const [failed, setFailed] = useState(false)
  const relative = context && src && workspacePath(src, context.cwd)
  if (!src || failed) return <span>[图片不可用 · {alt}]</span>
  if (url) return <img src={url} alt={alt} onError={() => setFailed(true)} referrerPolicy="no-referrer" />
  if (!relative && !/^https:\/\//i.test(src)) return <FileLink path={src}>图片 · {alt || src}</FileLink>
  return <button className="markdown-link" title={src} onClick={async () => {
    if (relative && context?.api) {
      try { setUrl(await context.api.image(relative, context.cwd)) } catch { setFailed(true) }
    } else if (window.confirm('加载远程图片？请求会发送到 ' + src)) setUrl(src)
  }}>查看图片 · {alt || src}</button>
}

export function linkText(children: ReactNode) {
  if (Array.isArray(children)) return children.map((child, i): ReactNode => <span key={i}>{linkText(child)}</span>)
  if (typeof children !== 'string') return children
  const path = /((?:[A-Za-z]:[\\/]|\.\/)?(?:[\w@.-]+[\\/])*[\w@.-]+\.(?:tsx?|jsx?|mjs|css|html?|vue|py|go|rs|java|cs|cpp|c|h|md|txt|toml|json|ya?ml|sql|sh|ps1|xml|svg)(?::\d+(?::\d+)?|#L\d+)?)(?![\w/])/gi
  return children.split(path).map((part, i) => i % 2 ? <FileLink key={i} path={part}>{part}</FileLink> : part)
}
