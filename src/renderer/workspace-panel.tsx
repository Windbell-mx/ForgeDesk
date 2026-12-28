import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { GitConfig, GitStatus, WorkspaceApi, WorkspaceEntry } from '../shared/workspace'
import { DiffButton } from './diff-view'

type Tab = 'files' | 'git'
const languageFor = (path: string) => {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) return 'typescript'
  if (['json', 'jsonc'].includes(ext)) return 'json'
  if (['css', 'scss', 'html', 'xml', 'svg'].includes(ext)) return ext
  if (['md', 'mdx'].includes(ext)) return 'markdown'
  if (['py', 'pyi'].includes(ext)) return 'python'
  if (['rs'].includes(ext)) return 'rust'
  if (['go'].includes(ext)) return 'go'
  if (['java', 'kt'].includes(ext)) return 'java'
  if (['c', 'h', 'cpp', 'hpp'].includes(ext)) return 'cpp'
  if (['sh', 'bash', 'zsh', 'ps1'].includes(ext)) return 'shell'
  if (['yml', 'yaml'].includes(ext)) return 'yaml'
  return 'plain'
}
const keywords = new Set(('const let var function return if else for while do switch case break continue class extends implements interface type enum import from export default async await new this super throw try catch finally typeof instanceof in of void null undefined true false public private protected static readonly async def lambda pass raise with as and or not self fn pub struct impl mod use crate match loop mut ref trait where move unsafe dyn let Some None Ok Err async await go package fmt defer select chan map range nil').split(' '))
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
function highlighted(code: string, language: string) {
  if (language === 'plain' || language === 'markdown') return escape(code)
  const pattern = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|<!--[\s\S]*?-->|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b|=>|===?|!==?|<=|>=|\+\+|--|&&|\|\||[{}()[\].,;:+*/%!?=<>|&~-])/g
  return code.replace(pattern, token => {
    const safe = escape(token)
    let type = ''
    if (/^(\/\/|\/\*|#|<!--)/.test(token)) type = 'comment'
    else if (/^["'`]/.test(token)) type = 'string'
    else if (/^\d/.test(token)) type = 'number'
    else if (keywords.has(token)) type = 'keyword'
    else if (/^[A-Z]/.test(token)) type = 'type'
    else if (/^\w/.test(token)) type = 'identifier'
    else type = 'operator'
    return `<span class="syntax-${type}">${safe}</span>`
  })
}
const emptyGit: GitStatus = { root: null, branch: '', changes: [], stagedCount: 0 }
const emptyGitConfig: GitConfig = { root: null, remoteUrl: '', userName: '', userEmail: '', useSystemProxy: false, systemProxy: '' }

export function WorkspacePanel({ api, cwd, onClose, onFileChange, sidebarMode = false, sidebarBasis }: { api: WorkspaceApi; cwd?: string; onClose?: () => void; onFileChange: (path: string) => void; sidebarMode?: boolean; sidebarBasis?: number }) {
  const [tab, setTab] = useState<Tab>('files')
  const [directory, setDirectory] = useState('')
  const [entries, setEntries] = useState<WorkspaceEntry[]>([])
  const [file, setFile] = useState('')
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState('')
  const [git, setGit] = useState<GitStatus>(emptyGit)
  const [selected, setSelected] = useState(new Set<string>())
  const stageable = useMemo(() => git.changes.filter(change => change.unstaged || change.untracked).map(change => change.path), [git])
  const allSelected = stageable.length > 0 && selected.size === stageable.length
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [gitConfig, setGitConfig] = useState<GitConfig>(emptyGitConfig)
  const [gitConfigOpen, setGitConfigOpen] = useState(false)
  const [connectionCheck, setConnectionCheck] = useState<{ ok: boolean; message: string; refs?: number } | null>(null)
  const [checkingConnection, setCheckingConnection] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const code = useMemo(() => highlighted(content, languageFor(file)), [content, file])
  const dirty = !!file && content !== saved

  async function loadDirectory(path: string) {
    if (!cwd) { setEntries([]); setDirectory(''); return }
    setError('')
    try { setEntries(await api.list(path)); setDirectory(path) }
    catch (reason) { setError(String(reason)); setEntries([]) }
  }
  async function openGitConfig() {
    if (!cwd) return
    setError(''); setNotice('')
    try { setGitConfig(await api.gitConfig()); setGitConfigOpen(true) }
    catch (reason) { setError(String(reason)) }
  }
  async function checkRepositoryConnection() {
    if (!cwd || checkingConnection) return
    setCheckingConnection(true); setConnectionCheck(null)
    try { setConnectionCheck(await api.checkGitConnection(gitConfig.remoteUrl, gitConfig.useSystemProxy)) }
    catch { setConnectionCheck({ ok: false, message: '\u8fde\u63a5\u68c0\u6d4b\u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5' }) }
    finally { setCheckingConnection(false) }
  }
  async function saveRepositoryConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!cwd || busy) return
    setBusy(true); setError(''); setNotice('')
    try { setGitConfig(await api.saveGitConfig({ remoteUrl: gitConfig.remoteUrl, userName: gitConfig.userName, userEmail: gitConfig.userEmail, useSystemProxy: gitConfig.useSystemProxy })); setGitConfigOpen(false); setNotice('Git 仓库设置已保存'); await refreshGit() }
    catch (reason) { setError(String(reason)) }
    finally { setBusy(false) }
  }
  async function refreshGit() {
    if (!cwd) { setGit(emptyGit); setError(''); return }
    try {
      const status = await api.gitStatus()
      setGit(status)
      setSelected(current => new Set(status.changes.filter(change => (change.unstaged || change.untracked) && current.has(change.path)).map(change => change.path)))
      setError('')
    }
    catch (reason) { setError(String(reason)) }
  }
  async function openFile(path: string) {
    if (!cwd) return
    setError('')
    if (sidebarMode) { onFileChange(path); return }
    try { const text = await api.read(path, cwd); setFile(path); setContent(text); setSaved(text); onFileChange(path) }
    catch (reason) { setError(String(reason)) }
  }
  async function saveFile() {
    if (!cwd || !file || !dirty || busy) return
    setBusy(true); setError(''); setNotice('')
    try { await api.write(file, content, cwd); setSaved(content); setNotice('已保存') }
    catch (reason) { setError(String(reason)) }
    finally { setBusy(false) }
  }
  async function stageFiles() {
    if (!cwd || !selected.size || busy) return
    setBusy(true); setError(''); setNotice('')
    try { setGit(await api.gitStage([...selected])); setSelected(new Set()); setNotice('已更新暂存区') }
    catch (reason) { await refreshGit(); setError(String(reason)) }
    finally { setBusy(false) }
  }
  async function submitGit(action: 'commit' | 'push' | 'commitAndPush') {
    if (!cwd || busy || (action !== 'push' && (!message.trim() || !git.stagedCount))) return
    setBusy(true); setError(''); setNotice('')
    let committed = false
    try {
      if (action !== 'push') {
        setGit(await api.gitCommit(message))
        committed = true
        setMessage(''); setSelected(new Set()); setNotice('已提交到本地')
      }
      if (action !== 'commit') {
        setNotice(committed ? '本地提交成功，正在推送…' : '正在推送…')
        const target = await api.gitPush(cwd, git.branch)
        setNotice('已推送到 ' + target)
      }
    } catch (reason) {
      setNotice('')
      await refreshGit()
      const detail = String(reason).replace(/^Error: Error invoking remote method '[^']+': Error: /, '')
      setError((committed ? '已提交到本地，推送未完成。可点击“推送”重试。' : '') + detail)
    }
    finally { setBusy(false) }
  }

  useEffect(() => {
    setDirectory(''); setEntries([]); setFile(''); setContent(''); setSaved(''); setGit(emptyGit); setSelected(new Set()); setError(''); setNotice(''); onFileChange('')
    if (cwd) { void loadDirectory(''); void refreshGit() }
  }, [cwd])
  useEffect(() => { if (cwd && tab === 'git') void refreshGit() }, [cwd, tab])

  return <aside className={`workspace-panel${sidebarMode ? ' workspace-sidebar-panel' : ''}`} style={sidebarBasis === undefined ? undefined : { flexBasis: `${sidebarBasis}%` }} aria-label="工作区文件与 Git">
    <header className="workspace-panel-header">
      <div><strong>工作区</strong><span title={cwd}>{cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '未选择目录'}</span></div>
      {!sidebarMode && <button type="button" className="icon-button" aria-label="关闭文件区" title="关闭" onClick={onClose}>×</button>}
    </header>
    <nav className="workspace-tabs" aria-label="工作区面板">
      <button type="button" aria-current={tab === 'files' ? 'page' : undefined} onClick={() => setTab('files')}>文件</button>
      <button type="button" aria-current={tab === 'git' ? 'page' : undefined} onClick={() => setTab('git')}>Git {git.changes.length > 0 && <span>{git.changes.length}</span>}</button>
    </nav>
    {!cwd ? <p className="workspace-empty">先选择一个会话工作区。</p> : tab === 'files' ? <>
      {file && !sidebarMode ? <>
        <div className="file-toolbar">
          <button type="button" title="返回文件列表" onClick={() => { setFile(''); setError(''); onFileChange('') }}>‹ 文件</button>
          <span title={file}>{file.split('/').pop()}</span>
          {dirty && <i aria-label="未保存" title="未保存" />}
          <button type="button" className="save-file" disabled={!dirty || busy} onClick={() => void saveFile()}>保存</button>
        </div>
        <div className="code-editor" data-language={languageFor(file)}>
          <div className="line-numbers" aria-hidden="true">{content.split('\n').map((_, index) => <span key={index}>{index + 1}</span>)}</div>
          <div className="code-surface">
            <pre aria-hidden="true"><code dangerouslySetInnerHTML={{ __html: code + (content.endsWith('\n') ? ' ' : '') }} /></pre>
            <textarea ref={textarea} aria-label={`编辑 ${file}`} spellCheck={false} value={content} onChange={event => setContent(event.target.value)} onScroll={event => {
              const pre = event.currentTarget.previousElementSibling
              if (pre) { pre.scrollTop = event.currentTarget.scrollTop; pre.scrollLeft = event.currentTarget.scrollLeft }
              const gutter = event.currentTarget.parentElement?.previousElementSibling
              if (gutter) gutter.scrollTop = event.currentTarget.scrollTop
            }} onKeyDown={event => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void saveFile() }
              if (event.key === 'Tab') { event.preventDefault(); const start = event.currentTarget.selectionStart; const end = event.currentTarget.selectionEnd; const next = content.slice(0, start) + '  ' + content.slice(end); setContent(next); const editor = event.currentTarget; requestAnimationFrame(() => { editor.selectionStart = editor.selectionEnd = start + 2 }) }
            }} />
          </div>
        </div>
        <div className="editor-status"><span>{languageFor(file)}</span><span>{content.split('\n').length} 行</span><span>{dirty ? '未保存' : '已保存'}</span></div>
      </> : <>
        <div className="file-toolbar file-breadcrumb">
          <button type="button" disabled={!directory} onClick={() => void loadDirectory(directory.split('/').slice(0, -1).join('/'))}>工作区</button>
          {directory && <span> / {directory.split('/').join(' / ')}</span>}
          <button type="button" className="refresh-files" title="刷新" onClick={() => void loadDirectory(directory)}>↻</button>
        </div>
        <div className="file-list">{directory && <button type="button" className="file-entry" onClick={() => void loadDirectory(directory.split('/').slice(0, -1).join('/'))}><span>↰</span><span>..</span></button>}
          {entries.map(entry => <button type="button" key={entry.path} className="file-entry" onClick={() => entry.directory ? void loadDirectory(entry.path) : void openFile(entry.path)}><span>{entry.directory ? '▸' : '·'}</span><span title={entry.path}>{entry.name}</span><small>{entry.directory ? '' : entry.size !== undefined ? `${Math.ceil(entry.size / 1024)} KB` : ''}</small></button>)}
          {!entries.length && <p className="workspace-empty">此目录为空</p>}
        </div>
      </>}
    </> : <div className="git-panel">
      <div className="git-branch"><strong title={git.branch}>{git.branch || 'Git'}</strong><div>
        <button type="button" title="推送当前分支的本地提交" disabled={!git.root || busy} onClick={() => void submitGit('push')}>推送</button>
        <button type="button" title="仓库设置" aria-label="仓库设置" disabled={!git.root || busy} onClick={() => void openGitConfig()}>&#9881;</button>
        <button type="button" title="刷新 Git 状态" disabled={busy} onClick={() => void refreshGit()}>&#8635;</button>
      </div></div>
      {!git.root ? <p className="workspace-empty">当前工作区不在 Git 仓库中。</p> : <>
        {git.changes.length ? <>
          <div className="git-section-title">
            <label><input type="checkbox" aria-label="全选待暂存更改" disabled={!stageable.length || busy} checked={allSelected}
              ref={input => { if (input) input.indeterminate = selected.size > 0 && !allSelected }}
              onChange={event => setSelected(new Set(event.target.checked ? stageable : []))} />
              全选 ({selected.size}/{stageable.length})</label>
            <button type="button" disabled={!selected.size || busy} onClick={() => void stageFiles()}>暂存所选</button>
          </div>
          <ul className="git-changes">{git.changes.map(change => <li key={change.path}>
            <input type="checkbox" aria-label={`暂存 ${change.path}`} checked={selected.has(change.path)} disabled={busy || !(change.unstaged || change.untracked)} onChange={event => {
              const next = new Set(selected)
              if (event.target.checked) next.add(change.path)
              else next.delete(change.path)
              setSelected(next)
            }} />
            <button type="button" title={change.path} onClick={() => { setTab('files'); void openFile(change.path) }}><span>{change.status}</span>{change.path.split('/').pop()}</button>
            <small>{change.staged ? change.unstaged ? '部分暂存' : '已暂存' : change.status}</small>
            {cwd && <DiffButton path={change.path} load={() => api.gitDiff(change.path, cwd)} />}
          </li>)}</ul>
        </> : <p className="workspace-empty">工作区干净，没有待提交的更改。</p>}
        <div className="commit-box"><label htmlFor="commit-message">提交信息（已暂存 {git.stagedCount} 项）</label><textarea id="commit-message" rows={3} maxLength={200} disabled={busy} placeholder="描述这次更改" value={message} onChange={event => setMessage(event.target.value)} />
          <div className="git-commit-actions">
            <button type="button" disabled={!message.trim() || !git.stagedCount || busy} onClick={() => void submitGit('commitAndPush')}>提交并推送</button>
            <button type="button" disabled={!message.trim() || !git.stagedCount || busy} onClick={() => void submitGit('commit')}>仅本地提交</button>
          </div>
        </div>
      </>}
    </div>}
    {gitConfigOpen && <div className="git-config-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setGitConfigOpen(false) }}>
      <form className="git-config-dialog" onSubmit={event => void saveRepositoryConfig(event)} aria-label="Git 仓库设置">
        <div className="git-config-title"><strong>Git 仓库设置</strong><button type="button" aria-label="关闭" onClick={() => setGitConfigOpen(false)}>&times;</button></div>
        <div className="git-remote-field"><label htmlFor="git-remote-url">远程仓库地址</label><div className="git-remote-check-row"><input id="git-remote-url" value={gitConfig.remoteUrl} onChange={event => { setGitConfig(current => ({ ...current, remoteUrl: event.target.value })); setConnectionCheck(null) }} placeholder="https://github.com/user/repo.git or git@github.com:user/repo.git" /><button type="button" disabled={checkingConnection} onClick={() => void checkRepositoryConnection()}>{checkingConnection ? '检测中…' : '检测连接'}</button></div></div>
        {connectionCheck && <p className={`git-connection-result ${connectionCheck.ok ? 'success' : 'failure'}`} role="status">{connectionCheck.message}</p>}
        <p className="git-config-hint">留空会保留当前远程地址。设置仅写入当前 Git 仓库。</p>
        <div className="git-config-row"><label>提交用户名 <input value={gitConfig.userName} onChange={event => setGitConfig(current => ({ ...current, userName: event.target.value }))} placeholder="Git commit author" /></label><label>提交邮箱 <input type="email" value={gitConfig.userEmail} onChange={event => setGitConfig(current => ({ ...current, userEmail: event.target.value }))} placeholder="name@example.com" /></label></div>
        <label className="git-proxy-toggle"><input type="checkbox" checked={gitConfig.useSystemProxy} onChange={event => { setGitConfig(current => ({ ...current, useSystemProxy: event.target.checked })); setConnectionCheck(null) }} /><span><strong>使用系统代理</strong><small>{gitConfig.systemProxy || '系统未检测到可用代理，Git 将直连'}</small></span></label>
        <div className="git-config-actions"><button type="button" onClick={() => setGitConfigOpen(false)}>取消</button><button type="submit" disabled={busy}>{busy ? '保存中?' : '保存设置'}</button></div>
      </form>
    </div>}
    {error && <p className="workspace-message error-text" role="alert">{error}</p>}
    {notice && <p className="workspace-message" role="status">{notice}</p>}
  </aside>
}

export function WorkspaceEditor({ api, path, cwd, id, onDirty }: {
  api: WorkspaceApi; path: string; cwd: string; id: string; onDirty: (id: string, value: boolean) => void
}) {
  const [loaded, setLoaded] = useState(false)
  const [content, setContent] = useState('')
  const [saved, setSaved] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const code = useMemo(() => highlighted(content, languageFor(path)), [content, path])
  const dirty = content !== saved
  useEffect(() => { onDirty(id, dirty) }, [id, dirty, onDirty])
  useEffect(() => {
    let current = true
    setError('')
    void api.read(path, cwd).then(text => { if (current) { setContent(text); setSaved(text); setLoaded(true) } }).catch(reason => { if (current) setError(String(reason)) })
    return () => { current = false }
  }, [api, path, cwd])
  async function saveFile() {
    if (!dirty || busy) return
    setBusy(true); setError('')
    try { await api.write(path, content, cwd); setSaved(content) } catch (reason) { setError(String(reason)) } finally { setBusy(false) }
  }
  return <section className="workspace-panel editor-center" aria-label={`编辑 ${path}`}>
    <div className="file-toolbar"><span title={path}>{path}</span>{dirty && <i aria-label="未保存" title="未保存" />}<button type="button" className="save-file" disabled={!dirty || busy} onClick={() => void saveFile()}>保存</button></div>
    <div className="code-editor" data-language={languageFor(path)}>
      <div className="line-numbers" aria-hidden="true">{content.split('\n').map((_, index) => <span key={index}>{index + 1}</span>)}</div>
      <div className="code-surface"><pre aria-hidden="true"><code dangerouslySetInnerHTML={{ __html: code + (content.endsWith('\n') ? ' ' : '') }} /></pre>
        <textarea ref={textarea} disabled={!loaded} aria-label={`编辑 ${path}`} spellCheck={false} value={content} onChange={event => setContent(event.target.value)} onScroll={event => {
          const pre = event.currentTarget.previousElementSibling
          if (pre) { pre.scrollTop = event.currentTarget.scrollTop; pre.scrollLeft = event.currentTarget.scrollLeft }
          const gutter = event.currentTarget.parentElement?.previousElementSibling
          if (gutter) gutter.scrollTop = event.currentTarget.scrollTop
        }} onKeyDown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void saveFile() }
          if (event.key === 'Tab') { event.preventDefault(); const start = event.currentTarget.selectionStart; const end = event.currentTarget.selectionEnd; setContent(content.slice(0, start) + '  ' + content.slice(end)); const editor = event.currentTarget; requestAnimationFrame(() => { editor.selectionStart = editor.selectionEnd = start + 2 }) }
        }} />
      </div>
    </div>
    <div className="editor-status"><span>{languageFor(path)}</span><span>{content.split('\n').length} 行</span><span>{dirty ? '未保存' : '已保存'}</span></div>
    {error && <p className="workspace-message error-text" role="alert">{error}</p>}
  </section>
}
