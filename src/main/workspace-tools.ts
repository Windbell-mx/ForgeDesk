import { execFile, spawn } from 'node:child_process'
import { readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { FileComparison, GitChange, GitConfig, GitConfigInput, GitStatus, WorkspaceEntry } from '../shared/workspace'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const ignoredDirectories = new Set(['.git', 'node_modules'])

export async function openWorkspaceTerminal(cwd: string) {
  if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('Invalid workspace directory')
  if (process.platform !== 'win32') throw new Error('目前仅支持在 Windows 上打开终端。')
  // The console host may override the startup directory. Set the interactive shell's location too.
  // Pass the directory as data; Start-Process treats brackets as wildcards, unlike -LiteralPath.
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const init = 'try { Set-Location -LiteralPath $env:FORGEDESK_TERMINAL_CWD -ErrorAction Stop } catch { exit 1 }; Remove-Item Env:FORGEDESK_TERMINAL_CWD'
  const launcher = [
    "Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ErrorAction Stop",
    '-WorkingDirectory ([Management.Automation.WildcardPattern]::Escape($env:FORGEDESK_TERMINAL_CWD))',
    `-ArgumentList '-NoLogo','-NoProfile','-NoExit','-Command','${init}'`,
  ].join(' ')
  await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command', launcher], {
    cwd, env: { ...process.env, FORGEDESK_TERMINAL_CWD: cwd }, windowsHide: true, timeout: 10_000,
  })
}

const inside = (root: string, target: string) => {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

async function safePath(workspace: string, input: string, allowMissing = false) {
  const root = await realpath(workspace)
  if (typeof input !== 'string' || input.includes('\0') || isAbsolute(input)) throw new Error('Invalid workspace path')
  const target = resolve(root, input || '.')
  if (!inside(root, target)) throw new Error('Path is outside the current workspace')
  try {
    const actual = await realpath(target)
    if (!inside(root, actual)) throw new Error('Path is outside the current workspace')
    return { root, target: actual }
  } catch (error) {
    if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = await realpath(resolve(target, '..'))
    if (!inside(root, parent)) throw new Error('Path is outside the current workspace')
    return { root, target }
  }
}

function runGit(cwd: string, args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], { shell: false, windowsHide: true })
    child.stdin.on('error', reject)
    child.stdin.end(input)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (stdout.length + chunk.length > 16_000_000) {
        child.kill()
        reject(new Error('Git 输出过大，无法完整读取，请减少更改后重试。'))
        return
      }
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16_000) })
    child.once('error', reject)
    child.once('close', code => resolveResult({ code: code ?? 1, stdout, stderr }))
  })
}

function runGitWithTimeout(cwd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn('git', ['-C', cwd, ...args], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-1_000_000) })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16_000) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      resolveResult({ code: timedOut ? 124 : code ?? 1, stdout, stderr: timedOut ? 'Connection timed out' : stderr })
    })
  })
}

async function gitRoot(workspace: string): Promise<string | null> {
  const result = await runGit(workspace, ['rev-parse', '--show-toplevel']).catch(() => null)
  if (!result || result.code !== 0) return null
  const root = await realpath(result.stdout.trim())
  const workspaceRoot = await realpath(workspace)
  if (!inside(workspaceRoot, root)) throw new Error('Git repository root is outside the current workspace')
  return root
}

export async function listWorkspaceFiles(workspace: string, directory = ''): Promise<WorkspaceEntry[]> {
  const { root, target } = await safePath(workspace, directory)
  if (!(await stat(target)).isDirectory()) throw new Error('Path is not a directory')
  const entries = await readdir(target, { withFileTypes: true })
  const result: WorkspaceEntry[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink() || (entry.isDirectory() && ignoredDirectories.has(entry.name))) continue
    const path = relative(root, resolve(target, entry.name)).split(sep).join('/')
    const item: WorkspaceEntry = { name: entry.name, path, directory: entry.isDirectory() }
    if (entry.isFile()) {
      try { item.size = (await stat(resolve(target, entry.name))).size } catch { continue }
    }
    result.push(item)
  }
  return result.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)).slice(0, 500)
}

export async function readWorkspaceImage(workspace: string, path: string) {
  const { target } = await safePath(workspace, path)
  const info = await stat(target)
  const extension = target.match(/\.(png|jpe?g|gif|webp)$/i)?.[1]?.toLowerCase()
  if (!extension || !info.isFile() || info.size > MAX_FILE_BYTES * 2) throw new Error('图片类型或大小不支持。')
  const data = await readFile(target)
  return 'data:image/' + (extension === 'jpg' ? 'jpeg' : extension) + ';base64,' + data.toString('base64')
}

export async function readWorkspaceFile(workspace: string, path: string): Promise<string> {
  const { target } = await safePath(workspace, path)
  const info = await stat(target)
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('File is not editable or exceeds the 2 MB limit')
  const content = await readFile(target, 'utf8')
  if (content.includes('\0')) throw new Error('Binary files cannot be opened in the editor')
  return content
}

export async function writeWorkspaceFile(workspace: string, path: string, content: string) {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new Error('File exceeds the 2 MB limit')
  const { root, target } = await safePath(workspace, path, true)
  const parent = await realpath(resolve(target, '..'))
  if (!inside(root, parent)) throw new Error('Path is outside the current workspace')
  await writeFile(target, content, 'utf8')
}

export async function getGitStatus(workspace: string): Promise<GitStatus> {
  const repo = await gitRoot(workspace)
  if (!repo) return { root: null, branch: '', changes: [], stagedCount: 0 }
  const [branchResult, statusResult] = await Promise.all([
    runGit(repo, ['symbolic-ref', '-q', 'HEAD']),
    runGit(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  ])
  if (statusResult.code !== 0) throw new Error(statusResult.stderr.trim() || 'Unable to read Git status')
  const records = statusResult.stdout.split('\0')
  const workspaceRoot = await realpath(workspace)
  const repoPrefix = relative(workspaceRoot, repo).split(sep).join('/')
  const changes: GitChange[] = []
  for (let index = 0; index < records.length; index++) {
    const record = records[index] ?? ''
    if (record.length < 4) continue
    const x = record[0] ?? ' '
    const y = record[1] ?? ' '
    // With -z the destination comes first, followed by the original path.
    const path = [repoPrefix, record.slice(3)].filter(Boolean).join('/')
    const originalPath = /[RC]/.test(x + y) ? records[++index] : undefined
    const untracked = x === '?' && y === '?'
    changes.push({ path, originalPath, status: untracked ? '??' : `${x}${y}`, staged: !untracked && x !== ' ', unstaged: !untracked && y !== ' ', untracked })
  }
  return { root: repo, branch: branchResult.code === 0 ? branchResult.stdout.trim().replace(/^refs\/heads\//, '') : 'detached', changes,
    stagedCount: changes.filter(change => change.staged).length }
}
async function gitConfigValue(repo: string, key: string): Promise<string> {
  const result = await runGit(repo, ['config', '--local', '--get', key])
  return result.code === 0 ? result.stdout.trim() : ''
}

export function systemProxyUrl(proxyConfiguration: string): string {
  const entry = proxyConfiguration.split(';').map(value => value.trim()).find(value => value && !/^DIRECT$/i.test(value))
  if (!entry) return ''
  const match = /^(PROXY|HTTPS|SOCKS|SOCKS5|SOCKS5H)\s+(.+)$/i.exec(entry)
  if (!match) return ''
  const protocol = match[1]!.toUpperCase()
  const host = match[2]!.trim()
  if (!/^[a-z0-9.\-\[\]:]+$/i.test(host)) return ''
  const scheme = protocol === 'HTTPS' ? 'https' : protocol.startsWith('SOCKS') ? 'socks5h' : 'http'
  return scheme + '://' + host
}

export async function getGitConfig(workspace: string, proxyConfiguration = ''): Promise<GitConfig> {
  const root = await gitRoot(workspace)
  if (!root) return { root: null, remoteUrl: '', userName: '', userEmail: '', useSystemProxy: false, systemProxy: '' }
  const [remoteUrl, userName, userEmail, useSystemProxy] = await Promise.all([
    gitConfigValue(root, 'remote.origin.url'), gitConfigValue(root, 'user.name'),
    gitConfigValue(root, 'user.email'), gitConfigValue(root, 'forgedesk.useSystemProxy'),
  ])
  return { root, remoteUrl, userName, userEmail, useSystemProxy: useSystemProxy === 'true', systemProxy: systemProxyUrl(proxyConfiguration) }
}

export async function saveGitConfig(workspace: string, input: GitConfigInput, proxyConfiguration = ''): Promise<GitConfig> {
  const status = await getGitStatus(workspace)
  if (!status.root) throw new Error('This workspace is not inside a Git repository')
  if (!input || typeof input !== 'object' || typeof input.remoteUrl !== 'string' || typeof input.userName !== 'string' || typeof input.userEmail !== 'string' || typeof input.useSystemProxy !== 'boolean') throw new Error('Invalid Git repository settings')
  const remoteUrl = input.remoteUrl.trim(), userName = input.userName.trim(), userEmail = input.userEmail.trim()
  for (const value of [remoteUrl, userName, userEmail]) if (value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Git settings contain invalid characters or are too long')
  if (remoteUrl && !/^(https?:\/\/|ssh:\/\/|git@|file:\/\/|\.\.?[\/])/.test(remoteUrl)) throw new Error('Remote URL must use HTTPS, SSH, file, or a relative repository path')
  const repo = status.root
  const set = async (key: string, value: string) => {
    const result = await runGit(repo, ['config', '--local', key, value])
    if (result.code !== 0) throw new Error(result.stderr.trim() || 'Unable to save Git setting: ' + key)
  }
  const unset = async (key: string) => { await runGit(repo, ['config', '--local', '--unset-all', key]) }
  if (remoteUrl) {
    const existing = await gitConfigValue(repo, 'remote.origin.url')
    const result = await runGit(repo, ['remote', existing ? 'set-url' : 'add', 'origin', remoteUrl])
    if (result.code !== 0) throw new Error(result.stderr.trim() || 'Unable to configure origin remote')
  }
  if (userName) await set('user.name', userName); else await unset('user.name')
  if (userEmail) await set('user.email', userEmail); else await unset('user.email')

  const managed = await gitConfigValue(repo, 'forgedesk.proxyManaged') === 'true'
  if (input.useSystemProxy) {
    if (!managed) {
      const previous = await runGit(repo, ['config', '--local', '--get', 'http.proxy'])
      await set('forgedesk.previousHttpProxyPresent', previous.code === 0 ? 'true' : 'false')
      if (previous.code === 0) await set('forgedesk.previousHttpProxy', previous.stdout.trim())
      await set('forgedesk.proxyManaged', 'true')
    }
    const proxy = systemProxyUrl(proxyConfiguration)
    if (proxy) await set('http.proxy', proxy); else await unset('http.proxy')
    await set('forgedesk.useSystemProxy', 'true')
  } else {
    if (managed) {
      const hadPrevious = await gitConfigValue(repo, 'forgedesk.previousHttpProxyPresent') === 'true'
      const previous = await gitConfigValue(repo, 'forgedesk.previousHttpProxy')
      if (hadPrevious) await set('http.proxy', previous); else await unset('http.proxy')
      await unset('forgedesk.proxyManaged'); await unset('forgedesk.previousHttpProxyPresent'); await unset('forgedesk.previousHttpProxy')
    }
    await unset('forgedesk.useSystemProxy')
  }
  return getGitConfig(workspace, proxyConfiguration)
}

export async function checkGitConnection(workspace: string, inputRemoteUrl: string, useSystemProxy: boolean, proxyConfiguration = '') {
  const repo = await gitRoot(workspace)
  if (!repo) return { ok: false, message: '当前工作区不在 Git 仓库中' }
  const remoteUrl = inputRemoteUrl.trim() || await gitConfigValue(repo, 'remote.origin.url')
  if (!remoteUrl) return { ok: false, message: '请填写远程仓库地址，或先配置 origin' }
  if (remoteUrl.length > 2048 || /[\u0000-\u001f\u007f]/.test(remoteUrl) || !/^(https?:\/\/|ssh:\/\/|git@|file:\/\/|\.\.?[\/])/.test(remoteUrl)) {
    return { ok: false, message: '远程仓库地址格式无效' }
  }

  const proxy = useSystemProxy ? systemProxyUrl(proxyConfiguration) : ''
  const args = ['-c', `http.proxy=${proxy}`, 'ls-remote', '--heads', remoteUrl]
  try {
    const result = await runGitWithTimeout(repo, args, 20_000)
    if (result.code === 0) {
      const refs = result.stdout.split(/\r?\n/).filter(Boolean).length
      return { ok: true, message: refs ? `连接成功，发现 ${refs} 个分支引用` : '连接成功，仓库暂无分支引用', refs }
    }
    if (result.code === 124) return { ok: false, message: '连接超时（20 秒），请检查网络或代理设置' }
    const stderr = result.stderr.toLowerCase()
    if (/authentication failed|could not read username|terminal prompts disabled|permission denied \(publickey\)|authentication required/.test(stderr)) {
      return { ok: false, message: '连接到远程仓库，但身份验证失败；请检查访问权限或 SSH 密钥' }
    }
    if (/repository not found|does not appear to be a git repository|not found/.test(stderr)) {
      return { ok: false, message: '仓库不存在或当前账号没有访问权限' }
    }
    if (/could not resolve|name or service not known|unable to access|failed to connect|connection refused|network is unreachable/.test(stderr)) {
      return { ok: false, message: '无法连接远程仓库，请检查网络、地址和代理设置' }
    }
    return { ok: false, message: '连接失败，请检查远程地址、网络和仓库权限' }
  } catch {
    return { ok: false, message: '无法启动 Git 连接检测' }
  }
}

export async function stageGitFiles(workspace: string, paths: string[]): Promise<GitStatus> {
  if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string')) throw new Error('Select files to stage')
  const status = await getGitStatus(workspace)
  if (!status.root) throw new Error('This workspace is not inside a Git repository')
  const allowed = new Set(status.changes.filter(change => change.unstaged || change.untracked).map(change => change.path))
  const selected = [...new Set(paths)]
  for (const path of selected) {
    if (!allowed.has(path) || !inside(status.root, resolve(status.root, path))) throw new Error('所选更改已失效，请刷新 Git 状态后重试。')
  }
  // Pass Git's own paths literally, including deletions, without the Windows command-line length limit.
  const result = await runGit(status.root, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], selected.join('\0') + '\0')
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Unable to stage selected files')
  return getGitStatus(workspace)
}

export async function commitGitChanges(workspace: string, message: string): Promise<GitStatus> {
  if (typeof message !== 'string' || message.trim().length < 1 || message.trim().length > 200) throw new Error('Commit message must be 1 to 200 characters')
  const status = await getGitStatus(workspace)
  if (!status.root || status.stagedCount === 0) throw new Error('Stage at least one file before committing')
  const result = await runGit(status.root, ['commit', '-m', message.trim()])
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Git commit failed')
  return getGitStatus(workspace)
}

export async function pushGitBranch(workspace: string, branch: string): Promise<string> {
  const repo = await gitRoot(workspace)
  if (!repo) throw new Error('当前工作区不在 Git 仓库中。')
  const head = await runGit(repo, ['symbolic-ref', '-q', 'HEAD'])
  if (head.code !== 0) throw new Error('请先切换到分支再推送。')
  const ref = head.stdout.trim()
  if (ref !== 'refs/heads/' + branch) throw new Error('当前分支已切换，请刷新 Git 状态后重试。')

  const upstream = await runGit(repo, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', ref])
  if (upstream.code !== 0) throw new Error('无法读取上游分支。')
  if (!upstream.stdout) throw new Error('当前分支还没有可推送的提交。')
  const [name, mergeRef] = upstream.stdout.trim().split('\0')
  const remote = name || 'origin'
  const target = mergeRef || ref
  if (remote === '.' || !target.startsWith('refs/heads/')) throw new Error('请先为当前分支配置远程上游分支。')
  const url = await runGit(repo, ['remote', 'get-url', '--push', '--', remote])
  if (url.code !== 0) throw new Error('未找到远程仓库，请在仓库设置中配置 origin 或检查上游分支。')

  const args = ['push', '--porcelain', ...(!name ? ['--set-upstream'] : []), '--', remote, ref + ':' + target]
  const result = await runGitWithTimeout(repo, args, 120_000)
  if (result.code === 124) throw new Error('推送超时，请检查网络和远程分支状态后重试。')
  if (result.code !== 0) {
    const details = result.stdout + result.stderr
    if (/non-fast-forward|fetch first/i.test(details)) throw new Error('远程分支有新提交，请先拉取并整合更改再推送。')
    if (/authentication|permission denied|could not read username|403|terminal prompts disabled/i.test(details)) throw new Error('推送未获授权，请检查 Git 登录状态、SSH 密钥或写入权限。')
    if (/remote rejected|protected branch/i.test(details)) throw new Error('远程仓库拒绝推送，请检查分支保护规则和写入权限。')
    throw new Error('推送失败，请检查远程仓库地址、权限和网络连接。')
  }
  return remote + '/' + target.slice('refs/heads/'.length)
}

function comparisonText(bytes: Buffer) {
  const text = bytes.toString('utf8')
  if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) throw new Error('仅支持对比 UTF-8 文本文件。')
  return text
}

async function headText(repo: string, path: string) {
  const head = await runGit(repo, ['rev-parse', '--verify', 'HEAD'])
  if (head.code !== 0) return null
  // Look up a literal path once and read the immutable blob, even if HEAD moves afterwards.
  const tree = await runGit(repo, ['--literal-pathspecs', 'ls-tree', '-z', '-l', head.stdout.trim(), '--', path])
  if (tree.code !== 0) throw new Error('无法读取 Git 原版。')
  if (!tree.stdout) return null
  const entry = /^100\d{3} blob ([a-f0-9]+)\s+(\d+)\t/.exec(tree.stdout)
  if (!entry || Number(entry[2]) > MAX_FILE_BYTES) throw new Error('仅支持对比不超过 2 MB 的普通文件。')
  const { stdout } = await promisify(execFile)('git', ['cat-file', 'blob', entry[1]!], {
    cwd: repo, windowsHide: true, encoding: 'buffer', maxBuffer: MAX_FILE_BYTES,
  })
  return comparisonText(stdout)
}

export async function gitFileDiff(cwd: string, path: string): Promise<FileComparison> {
  const status = await getGitStatus(cwd)
  const file = status.changes.find(change => change.path === path)
  if (!status.root || !file) throw new Error('文件变更已失效，请刷新 Git 状态。')
  const repoPath = file.originalPath ?? path
  if (!inside(status.root, resolve(status.root, repoPath))) throw new Error('文件超出仓库范围。')
  const before = await headText(status.root, repoPath)
  let after: string | null = null
  try {
    const { root, target } = await safePath(cwd, path)
    const info = await stat(target)
    if (resolve(root, path) !== target || !info.isFile() || info.size > MAX_FILE_BYTES) {
      throw new Error('仅支持对比不超过 2 MB 的普通文件。')
    }
    after = comparisonText(await readFile(target))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !file.status.includes('D')) throw error
  }
  return { before, after, originalPath: file.originalPath }
}
