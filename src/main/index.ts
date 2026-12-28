import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, session, shell, type IpcMainInvokeEvent } from 'electron'
import log from 'electron-log/main'
import { CLEAR_LOGS_CHANNEL, COPY_TEXT_CHANNEL, DIAGNOSTICS_CHANNEL, LOGS_CHANNEL, type AgentKind, type Diagnostics } from '../shared/diagnostics'
import { CLAUDE_CHANNELS, CODEX_CHANNELS, CODEX_SANDBOX_CHANNELS, MAX_PROMPT } from '../shared/chat'
import { validImages } from '../shared/attachments'
import { writeFile } from 'node:fs/promises'
import { exportMarkdown } from './conversation-export'
import { publisher } from './chat-publisher'
import { isThemeMode, THEME_CHANNELS } from '../shared/appearance'
import { ClaudeWorkspace } from './claude'
import { CodexWorkspace } from './codex'
import { SessionStore } from './session-store'
import { clearAuditLog, configureAuditLog, pruneAuditLog } from './audit-log'
import { probeCli } from './cli'
import { checkAgent, installAgent, registry } from './agent-updates'
import { openDatabase, SCHEMA_VERSION } from './database'
import { checkGitConnection, commitGitChanges, getGitConfig, getGitStatus, listWorkspaceFiles, openWorkspaceTerminal, pushGitBranch, readWorkspaceFile, saveGitConfig, stageGitFiles, systemProxyUrl, writeWorkspaceFile } from './workspace-tools'
import { workspaceChannels } from '../shared/workspace'
import { gitFileDiff, readWorkspaceImage } from './workspace-tools'
import { WorkspaceShells } from './workspace-shells'
import { agentNames, RELEASES_URL, UPDATE_CHANNELS, type AgentUpdate } from '../shared/updates'

let window: BrowserWindow | null = null
const shells = { codex: new WorkspaceShells(), claude: new WorkspaceShells() }
function disposeShells() {
  shells.codex.dispose()
  shells.claude.dispose()
}
let claude: ClaudeWorkspace | undefined
let codex: CodexWorkspace | undefined
let database: ReturnType<typeof openDatabase> | undefined
let auditCleanupTimer: NodeJS.Timeout | undefined
const mainDirectory = dirname(fileURLToPath(import.meta.url))
const rendererFile = join(mainDirectory, '../renderer/index.html')
const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const rendererUrl = devUrl ? new URL(devUrl).href : pathToFileURL(rendererFile).href
if (devUrl && (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(devUrl).hostname) || !/^https?:/.test(devUrl))) {
  throw new Error('Renderer development URL must use HTTP(S) on loopback')
}
const userDataOverride = app.commandLine.getSwitchValue('user-data-dir')
if (isAbsolute(userDataOverride)) {
  mkdirSync(userDataOverride, { recursive: true })
  app.setPath('userData', userDataOverride)
  app.setPath('sessionData', userDataOverride)
}

function assertSender(event: IpcMainInvokeEvent, validArgs: boolean, name: string) {
  const contents = window?.webContents
  const frame = event.senderFrame
  if (!validArgs || !contents || event.sender !== contents || !frame || frame !== contents.mainFrame || frame.url !== rendererUrl) {
    throw new Error(`Invalid ${name} request`)
  }
}

const hasTitleOverlay = process.platform === 'win32' || process.platform === 'linux'

function windowPalette() {
  // Match the canvas and text colors in the renderer's two schemes.
  return nativeTheme.shouldUseDarkColors
    ? { color: '#1c1d20', symbolColor: '#f2f2f5' }
    : { color: '#f7f8fa', symbolColor: '#22242a' }
}

function syncWindowAppearance() {
  if (!window || window.isDestroyed()) return
  const palette = windowPalette()
  window.setBackgroundColor(palette.color)
  if (hasTitleOverlay) window.setTitleBarOverlay(palette)
}

let updatingAgent: AgentKind | undefined

async function agentUpdate(kind: AgentKind, install: boolean): Promise<AgentUpdate> {
  const workspace = kind === 'codex' ? codex : claude
  if (updatingAgent || (install && workspace?.busy)) {
    return { error: true, message: '请等待当前任务或更新结束后重试。' }
  }
  if (install) updatingAgent = kind
  try {
    const probe = await probeCli(kind)
    const state = await checkAgent(probe, async url => {
      const response = await session.defaultSession.fetch(url, {
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000),
      })
      if (!response.ok) throw new Error('npm unavailable')
      return response.json()
    })
    if (!install || probe.status !== 'ready' || !state.available || !state.npm) return state
    const proxy = systemProxyUrl(await session.defaultSession.resolveProxy(registry))
    return await installAgent(probe, state, proxy, async detail => {
      if (!window || window.isDestroyed()) return false
      const { response } = await dialog.showMessageBox(window, {
        type: 'question', title: '更新 Agent', message: `更新 ${agentNames[kind]} 到 v${state.latest}？`, detail,
        buttons: ['取消', '确认更新'], defaultId: 0, cancelId: 0, noLink: true,
      })
      return response === 1
    }, () => workspace?.disconnectForUpdate())
  } catch {
    return { error: true, message: '无法完成操作，请重新检查 CLI。' }
  } finally {
    if (install) updatingAgent = undefined
  }
}

function registerUpdateHandlers() {
  for (const channel of [UPDATE_CHANNELS.checkAgent, UPDATE_CHANNELS.installAgent]) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const [kind] = args
      assertSender(event, args.length === 1 && (kind === 'codex' || kind === 'claude'), 'agent update')
      return agentUpdate(kind as AgentKind, channel === UPDATE_CHANNELS.installAgent)
    })
  }
  ipcMain.handle(UPDATE_CHANNELS.version, (event, ...args: unknown[]) => {
    assertSender(event, args.length === 0, 'updates')
    return app.getVersion()
  })
  ipcMain.handle(UPDATE_CHANNELS.check, async (event, ...args: unknown[]) => {
    assertSender(event, args.length === 0, 'updates')
    // Use Chromium's system proxy and the public release feed, without account cookies.
    const response = await session.defaultSession.fetch(`${RELEASES_URL}.atom`, {
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) throw new Error(`Release feed HTTP ${response.status}`)
    return response.text()
  })
  ipcMain.handle(UPDATE_CHANNELS.open, (event, ...args: unknown[]) => {
    assertSender(event, args.length === 0, 'updates')
    return shell.openExternal(RELEASES_URL)
  })
}

function registerAppearanceHandlers() {
  const file = join(app.getPath('userData'), 'appearance.json')
  try {
    const preference = JSON.parse(readFileSync(file, 'utf8'))
    if (isThemeMode(preference?.theme)) nativeTheme.themeSource = preference.theme
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('Appearance preferences could not be read')
  }
  nativeTheme.on('updated', syncWindowAppearance)
  ipcMain.handle(THEME_CHANNELS.read, (event, ...args: unknown[]) => {
    assertSender(event, args.length === 0, 'appearance')
    return nativeTheme.themeSource
  })
  ipcMain.handle(THEME_CHANNELS.set, (event, ...args: unknown[]) => {
    const [mode] = args
    assertSender(event, args.length === 1 && isThemeMode(mode), 'appearance')
    if (!isThemeMode(mode)) throw new Error('Invalid theme mode')
    const temporary = file + '.tmp'
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(temporary, JSON.stringify({ theme: mode }), 'utf8')
    renameSync(temporary, file)
    nativeTheme.themeSource = mode
    syncWindowAppearance()
    return mode
  })
}

function skipMaximizeAnimation(current: BrowserWindow) {
  if (process.platform !== 'win32') return
  const WM_SYSCOMMAND = 0x0112
  const SC_MAXIMIZE = 0xf030
  const DWMWA_TRANSITIONS_FORCEDISABLED = 3
  try {
    const koffi: typeof import('koffi') = createRequire(import.meta.url)('koffi')
    const setAttribute = koffi.load('dwmapi.dll').func(
      'long __stdcall DwmSetWindowAttribute(uintptr_t, uint32_t, const void *, uint32_t)',
    )
    const handle = current.getNativeWindowHandle()
    const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()
    const disableTransitions = (disabled: boolean) => {
      const value = new Int32Array([Number(disabled)])
      return setAttribute(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED, value, value.byteLength) === 0
    }
    // DWM scales the old surface independently of Chromium's resized frame. The
    // Electron 'maximize' event is too late: act before Windows handles the command.
    current.hookWindowMessage(WM_SYSCOMMAND, wParam => {
      if ((wParam.readUInt16LE() & 0xfff0) !== SC_MAXIMIZE || !disableTransitions(true)) return
      // Restore normal transitions after this command, even if maximization was cancelled.
      setImmediate(() => {
        if (!current.isDestroyed()) disableTransitions(false)
      })
    })
  } catch (error) {
    log.warn('Using default Windows maximize animation', error)
  }
}

function createWindow() {
  const palette = windowPalette()
  const current = new BrowserWindow({
    title: 'ForgeDesk', width: 1050, height: 700, minWidth: 600, minHeight: 540,
    icon: app.isPackaged ? undefined : join(app.getAppPath(), 'build/icon.png'),
    backgroundColor: palette.color, autoHideMenuBar: true, show: false,
    ...(hasTitleOverlay ? { titleBarStyle: 'hidden', titleBarOverlay: { ...palette, height: 36 } } : {}),
    webPreferences: {
      preload: join(mainDirectory, '../preload/index.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
    },
  })
  window = current
  skipMaximizeAnimation(current)
  current.on('close', event => {
    if (!updatingAgent) return
    event.preventDefault()
    void dialog.showMessageBox(current, { message: '正在更新 CLI，请稍后再退出。' })
  })
  current.webContents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(current, {
      type: 'warning', message: '仍有文件未保存，确定放弃修改并离开？',
      buttons: ['取消', '放弃修改'], defaultId: 0, cancelId: 0, noLink: true,
    })
    if (choice === 1) event.preventDefault()
  })
  current.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) disposeShells()
  })
  current.webContents.on('render-process-gone', disposeShells)
  current.webContents.once('destroyed', disposeShells)
  current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  current.webContents.on('will-navigate', (event) => event.preventDefault())
  current.webContents.on('will-frame-navigate', (event) => event.preventDefault())
  current.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  current.webContents.session.setPermissionCheckHandler(() => false)
  current.once('ready-to-show', () => current.show())
  current.once('closed', () => { if (window === current) window = null })
  const page = devUrl ? current.loadURL(rendererUrl) : current.loadFile(rendererFile)
  void page.catch(() => log.error('Renderer startup failed'))
}

async function confirmClaudeDirectory(cwd: string) {
  if (!window || window.isDestroyed()) return false
  const result = await dialog.showMessageBox(window, {
    type: 'warning', title: 'Claude Code', message: 'Trust this workspace?',
    detail: cwd + '\n\nClaude may run commands in this project according to the local configuration.',
    buttons: ['Cancel', 'Trust and continue'], defaultId: 0, cancelId: 0, noLink: true,
  })
  return result.response === 1
}

function registerChatHandlers(name: 'Codex' | 'Claude', channels: typeof CODEX_CHANNELS | typeof CLAUDE_CHANNELS) {
  const workspace = (event: IpcMainInvokeEvent, validArgs: boolean, readOnly = false) => {
    assertSender(event, validArgs, name)
    const [current, other] = name === 'Codex' ? [codex, claude] : [claude, codex]
    if (!readOnly && updatingAgent === name.toLowerCase()) throw new Error('CLI 正在更新，请稍后重试。')
    if (!readOnly && other?.busy) throw new Error('Wait for the other assistant to finish first')
    if (!current) throw new Error('Local database unavailable; cannot open sessions')
    return current
  }
  const uuid = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
  ipcMain.handle(channels.snapshot, (event, ...args: unknown[]) => {
    const [after] = args
    return workspace(event, args.length === 0 || (args.length === 1 && Number.isSafeInteger(after) && (after as number) >= 0), true)
      .snapshot(after as number | undefined)
  })
  ipcMain.handle(channels.export, async (event, ...args: unknown[]) => {
    const snapshot = workspace(event, args.length === 1 && uuid(args[0]), true).snapshot()
    if (!window || !snapshot || snapshot.selectedId !== args[0]) throw new Error('会话已切换。')
    const title = snapshot.sessions.find(session => session.id === snapshot.selectedId)?.title ?? name
    const content = exportMarkdown(snapshot, title, name)
    const result = await dialog.showSaveDialog(window, {
      title: snapshot.limitedHistory ? '导出已加载的最近记录' : '导出对话',
      defaultPath: 'ForgeDesk-' + title.replace(/[<>:"/\\|?*]/g, '_').slice(0, 60) + '.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    if (result.canceled || !result.filePath) return false
    await writeFile(result.filePath, content, 'utf8')
    return true
  })
  ipcMain.handle(channels.diff, (event, ...args: unknown[]) => {
    const active = workspace(event, args.length === 3 && uuid(args[0]) && uuid(args[1]) && typeof args[2] === 'string', true)
    if (active.snapshot()?.selectedId !== args[0]) throw new Error('会话已切换。')
    if (!active.changes) throw new Error('本轮快照已不可用。')
    return active.changes.diff(args[0] as string, args[1] as string, args[2] as string)
  })
  ipcMain.handle(channels.undo, (event, ...args: unknown[]) => {
    const active = workspace(event, args.length === 3 && uuid(args[0]) && uuid(args[1]) && (typeof args[2] === 'string' || args[2] === null))
    if (!active.changes || active.busy || active.snapshot()?.selectedId !== args[0]) throw new Error('会话已切换或仍在运行。')
    return active.changes.undo(args[0] as string, args[1] as string, args[2] as string | null)
  })
  ipcMain.handle(channels.create, (event, ...args: unknown[]) => {
    const current = window
    const active = workspace(event, args.length === 0)
    return active.create(async () => {
      if (!current || current.isDestroyed()) return
      const result = await dialog.showOpenDialog(current, {
        title: `选择 ${name} 工作目录`, defaultPath: active.selectedCwd, properties: ['openDirectory'],
      })
      return result.canceled ? undefined : result.filePaths[0]
    })
  })
  ipcMain.handle(channels.resume, (event, ...args: unknown[]) => {
    const [id] = args
    return workspace(event, args.length === 1 && uuid(id)).resume(id as string)
  })
  ipcMain.handle(channels.send, (event, ...args: unknown[]) => {
    const [text, rawSelection, images = []] = args
    if (!validImages(images)) throw new Error('图片格式不支持或总大小超过 4 MB。')
    const selection = rawSelection === undefined ? undefined : rawSelection
    const validSelection = selection === undefined || (selection !== null && typeof selection === 'object' &&
      typeof (selection as { model?: unknown }).model === 'string' && (selection as { model: string }).model.length <= 100 &&
      typeof (selection as { effort?: unknown }).effort === 'string' && (selection as { effort: string }).effort.length <= 32 &&
      ((selection as { approvalMode?: unknown }).approvalMode === undefined ||
        ['on-request', 'never', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions'].includes((selection as { approvalMode: string }).approvalMode)))
    return workspace(event, args.length <= 3 && validSelection && typeof text === 'string' && text.length <= MAX_PROMPT && text.trim().length > 0)
      .send(text as string, selection as import('../shared/chat').ModelSelection | undefined, images)
  })
  ipcMain.handle(channels.decide, (event, ...args: unknown[]) => {
    const [token, decision] = args
    const current = workspace(event, args.length === 2 && uuid(token) && (decision === 'accept' || decision === 'decline' || decision === 'cancel'))
    return current.decide(token as string, decision as 'accept' | 'decline' | 'cancel')
  })
  ipcMain.handle(channels.interrupt, (event, ...args: unknown[]) => workspace(event, args.length === 0).interrupt())
  ipcMain.handle(channels.renameSession, (event, ...args: unknown[]) => {
    const [id, title] = args
    if (typeof title !== 'string' || title.trim().length < 1 || title.trim().length > 80) throw new Error('Title must be between 1 and 80 characters')
    workspace(event, args.length === 2 && uuid(id) && title.trim() === title && !/[\u0000-\u001f\u007f]/.test(title))
      .renameSession(id as string, title as string)
  })
  ipcMain.handle(channels.deleteSession, (event, ...args: unknown[]) => {
    const [id] = args
    workspace(event, args.length === 1 && uuid(id)).deleteSession(id as string)
  })
}

function registerWorkspaceHandlers(kind: 'codex' | 'claude') {
  const channels = workspaceChannels(kind)
  const getRoot = (event: IpcMainInvokeEvent, validArgs: boolean, write = false) => {
    assertSender(event, validArgs, 'workspace tools')
    const current = kind === 'codex' ? codex : claude
    const other = kind === 'codex' ? claude : codex
    if (!current?.selectedCwd) throw new Error('Select a workspace first')
    if (write && (current.busy || other?.busy)) throw new Error('Wait for the active assistant task to finish before editing or committing')
    return current.selectedCwd
  }
  ipcMain.handle(channels.openTerminal, (event, ...args: unknown[]) => {
    return openWorkspaceTerminal(getRoot(event, args.length === 0))
  })
  const registry = shells[kind]
  const shellId = (event: IpcMainInvokeEvent, args: unknown[], count: number) => {
    const id = args[0]
    assertSender(event, args.length === count && typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id), 'terminal')
    return id as string
  }
  ipcMain.handle(channels.startShell, (event, ...args: unknown[]) => {
    const id = shellId(event, args, 4)
    const cwd = getRoot(event, true)
    if (cwd !== args[1]) throw new Error('Workspace changed')
    const sender = event.sender
    registry.start(id, cwd, args[2] as number, args[3] as number, message => {
      if (!sender.isDestroyed()) sender.send(channels.shellEvent, message)
    })
  })
  ipcMain.handle(channels.writeShell, (event, ...args: unknown[]) => {
    const id = shellId(event, args, 2)
    const data = args[1]
    if (typeof data !== 'string' || data.length > 65536) throw new Error('Invalid terminal input')
    registry.active(id, getRoot(event, true)).write(data)
  })
  ipcMain.handle(channels.resizeShell, (event, ...args: unknown[]) => {
    registry.resize(shellId(event, args, 3), getRoot(event, true), args[1] as number, args[2] as number)
  })
  ipcMain.handle(channels.shellAck, (event, ...args: unknown[]) => registry.acknowledge(shellId(event, args, 2), args[1] as number))
  ipcMain.handle(channels.closeShell, (event, ...args: unknown[]) => registry.close(shellId(event, args, 1)))
  ipcMain.handle(channels.list, (event, ...args: unknown[]) => {
    const [path] = args
    return listWorkspaceFiles(getRoot(event, args.length === 0 || (args.length === 1 && typeof path === 'string' && path.length <= 4096)), path as string | undefined)
  })
  ipcMain.handle(channels.image, (event, ...args: unknown[]) => {
    const root = getRoot(event, args.length === 2 && typeof args[0] === 'string' && args[0].length <= 4096)
    if (args[1] !== root) throw new Error('工作区已切换。')
    return readWorkspaceImage(root, args[0] as string)
  })
  ipcMain.handle(channels.openLink, async (event, ...args: unknown[]) => {
    const [value] = args
    getRoot(event, args.length === 1 && typeof value === 'string' && value.length <= 2048)
    const url = new URL(value as string)
    if (!window || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    const result = await dialog.showMessageBox(window, {
      message: '在默认浏览器打开此链接？', detail: url.href, buttons: ['取消', '打开'], defaultId: 0, cancelId: 0,
    })
    if (result.response === 1) await shell.openExternal(url.href)
  })
  ipcMain.handle(channels.read, (event, ...args: unknown[]) => {
    const [path] = args
    const root = getRoot(event, args.length === 2 && typeof path === 'string' && path.length > 0 && path.length <= 4096)
    if (args[1] !== root) throw new Error('工作目录已切换，请重新打开文件。')
    return readWorkspaceFile(root, path as string)
  })
  ipcMain.handle(channels.write, (event, ...args: unknown[]) => {
    const [path, content] = args
    const root = getRoot(event, args.length === 3 && typeof path === 'string' && path.length > 0 && path.length <= 4096 && typeof content === 'string')
    if (args[2] !== root) throw new Error('工作目录已切换，请返回原工作区保存。')
    return writeWorkspaceFile(root, path as string, content as string)
  })
  ipcMain.handle(channels.gitStatus, (event, ...args: unknown[]) => getGitStatus(getRoot(event, args.length === 0)))
  ipcMain.handle(channels.gitDiff, (event, ...args: unknown[]) => {
    const root = getRoot(event, args.length === 2 && typeof args[0] === 'string')
    if (root !== args[1]) throw new Error('工作目录已切换。')
    return gitFileDiff(root, args[0] as string)
  })
  ipcMain.handle(channels.gitStage, (event, ...args: unknown[]) => {
    const [paths] = args
    return stageGitFiles(getRoot(event, args.length === 1 && Array.isArray(paths) && paths.every(path => typeof path === 'string' && path.length <= 4096), true), paths as string[])
  })
  ipcMain.handle(channels.gitCommit, (event, ...args: unknown[]) => {
    const [message] = args
    return commitGitChanges(getRoot(event, args.length === 1 && typeof message === 'string' && message.length <= 200, true), message as string)
  })
  ipcMain.handle(channels.gitPush, (event, ...args: unknown[]) => {
    const [cwd, branch] = args
    const root = getRoot(event, args.length === 2 && typeof branch === 'string' && branch.length <= 4096, true)
    if (cwd !== root) throw new Error('工作目录已切换，请返回原工作区推送。')
    return pushGitBranch(root, branch as string)
  })
  ipcMain.handle(channels.gitConfig, async (event, ...args: unknown[]) => {
    const root = getRoot(event, args.length === 0)
    const proxy = await session.defaultSession.resolveProxy('https://github.com')
    return getGitConfig(root, proxy)
  })
  ipcMain.handle(channels.saveGitConfig, async (event, ...args: unknown[]) => {
    const [config] = args
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid Git repository settings')
    const value = config as { remoteUrl?: unknown; userName?: unknown; userEmail?: unknown; useSystemProxy?: unknown }
    const valid = args.length === 1 && typeof value.remoteUrl === 'string' && value.remoteUrl.length <= 2048 && typeof value.userName === 'string' && value.userName.length <= 2048 && typeof value.userEmail === 'string' && value.userEmail.length <= 2048 && typeof value.useSystemProxy === 'boolean'
    const root = getRoot(event, valid, true)
    const proxy = await session.defaultSession.resolveProxy('https://github.com')
    return saveGitConfig(root, value as import('../shared/workspace').GitConfigInput, proxy)
  })
  ipcMain.handle(channels.checkGitConnection, async (event, ...args: unknown[]) => {
    const [remoteUrl, useSystemProxy] = args
    const root = getRoot(event, args.length === 2 && typeof remoteUrl === 'string' && remoteUrl.length <= 2048 && typeof useSystemProxy === 'boolean')
    const remoteForProxy = (remoteUrl as string).trim() || (await getGitConfig(root)).remoteUrl
    const proxy = useSystemProxy && /^https?:\/\//i.test(remoteForProxy) ? await session.defaultSession.resolveProxy(remoteForProxy) : ''
    return checkGitConnection(root, remoteUrl as string, useSystemProxy as boolean, proxy)
  })
}
if (!app.requestSingleInstanceLock()) app.quit()
else void app.whenReady().then(() => {
  log.transports.file.maxSize = 1024 * 1024
  log.transports.file.level = 'info'
  configureAuditLog(join(app.getPath('userData'), 'logs', 'events.jsonl'))
  auditCleanupTimer = setInterval(pruneAuditLog, 60 * 60 * 1000)
  log.info('ForgeDesk starting', { version: app.getVersion(), platform: process.platform, packaged: app.isPackaged })
  process.on('uncaughtException', error => log.error('Uncaught main-process exception', error))
  process.on('unhandledRejection', error => log.error('Unhandled main-process rejection', error))
  try {
    mkdirSync(app.getPath('userData'), { recursive: true })
    database = openDatabase(join(app.getPath('userData'), 'forgedesk.sqlite3'))
    codex = new CodexWorkspace(new SessionStore(database, 'codex'), app.getVersion())
    claude = new ClaudeWorkspace(new SessionStore(database, 'claude'), confirmClaudeDirectory)
    codex.trackChanges()
    claude.trackChanges()
    for (const [agent, channel] of [[codex, CODEX_CHANNELS.update], [claude, CLAUDE_CHANNELS.update]] as const) {
      agent.onChange = publisher(() => window && !window.isDestroyed() && window.webContents.mainFrame.url === rendererUrl
        ? agent.snapshot() : null, state => window?.webContents.send(channel, state))
    }
    log.info('SQLite ready; schema', SCHEMA_VERSION)
  } catch {
    log.error('SQLite initialization failed')
  }
  ipcMain.handle(COPY_TEXT_CHANNEL, (event, ...args: unknown[]) => {
    const [text] = args
    assertSender(event, args.length === 1 && typeof text === 'string' && text.length <= 1_000_000, 'copy text')
    return clipboard.writeText(text as string)
  })
  ipcMain.handle(DIAGNOSTICS_CHANNEL, async (event, ...args: unknown[]): Promise<Diagnostics> => {
    assertSender(event, args.length === 0, 'diagnostics')
    const agents = await Promise.all([probeCli('codex'), probeCli('claude')])
    return {
      appVersion: app.getVersion(),
      database: codex ? { status: 'ready', schemaVersion: SCHEMA_VERSION } : { status: 'error' },
      agents,
    }
  })
  ipcMain.handle(LOGS_CHANNEL, (event, ...args: unknown[]) => {
    assertSender(event, args.length === 0, 'application logs')
    pruneAuditLog()
    const path = join(app.getPath('userData'), 'logs', 'events.jsonl')
    let events: import('../shared/diagnostics').ApplicationLogEvent[] = []
    try {
      const content = readFileSync(path, 'utf8').slice(-1024 * 1024)
      events = content.split(/\r?\n/).filter(Boolean).flatMap(line => {
        try { const value = JSON.parse(line); return value && typeof value.id === 'string' && typeof value.action === 'string' ? [value] : [] }
        catch { return [] }
      }).slice(-500).reverse()
    } catch { /* No audit events have been written yet. */ }
    return { path, events }
  })
  ipcMain.handle(CLEAR_LOGS_CHANNEL, (event, ...args: unknown[]) => {
    assertSender(event, args.length === 0, 'clear application logs')
    if (!clearAuditLog()) throw new Error('Could not clear the application logs')
  })
  registerChatHandlers('Codex', CODEX_CHANNELS)
  registerChatHandlers('Claude', CLAUDE_CHANNELS)
  registerWorkspaceHandlers('codex')
  registerWorkspaceHandlers('claude')
  for (const [name, channel] of Object.entries(CODEX_SANDBOX_CHANNELS)) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      assertSender(event, args.length === 0, 'Codex sandbox')
      if (updatingAgent === 'codex') throw new Error('Codex 正在更新，请稍后重试。')
      if (!codex) throw new Error('Local database unavailable')
      if (claude?.busy) throw new Error('Wait for Claude to finish before continuing')
      return name === 'check' ? codex.checkSandbox() : codex.configureSandbox()
    })
  }
  registerAppearanceHandlers()
  registerUpdateHandlers()
  createWindow()
})

app.on('will-quit', () => {
  disposeShells()
  if (auditCleanupTimer) clearInterval(auditCleanupTimer)
  claude?.stop()
  codex?.stop()
  database?.close()
})

app.on('window-all-closed', () => app.quit())






