import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { _electron, expect, test } from '@playwright/test'

const executablePath = resolve(process.env.FORGEDESK_SMOKE_EXE ?? 'release/win-unpacked/ForgeDesk.exe')

test.skip(process.platform !== 'win32', 'Windows x64 unpacked build')

test('packaged window isolates Renderer, opens SQLite and runs Windows PTY', async ({}, testInfo) => {
  const profile = testInfo.outputPath('profile')
  const home = testInfo.outputPath('empty-home')
  await mkdir(home, { recursive: true })
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['path', 'home', 'userprofile', 'appdata'].includes(name.toLowerCase())))
  const env = { ...cleanEnv, Path: join(process.env.SystemRoot ?? 'C:/Windows', 'System32'), HOME: home, USERPROFILE: home, APPDATA: home }
  const launch = () => _electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], env })
  const application = await launch()
  try {
    const page = await application.firstWindow()
    await page.locator('.app-shell').waitFor()
    // A missing native prebuild silently falls back to the default Windows animation.
    const win = await application.browserWindow(page)
    expect(await win.evaluate(w => w.isWindowMessageHooked(0x0112))).toBe(true) // WM_SYSCOMMAND
    const original = await win.evaluate(w => w.getBounds())
    await win.evaluate(w => w.maximize())
    await expect.poll(() => win.evaluate(w => w.isMaximized())).toBe(true)
    const size = await win.evaluate(w => w.getContentBounds())
    await expect.poll(() => page.locator('.app-shell').evaluate((el, size) => {
      const rect = el.getBoundingClientRect()
      return Math.abs(rect.right - size.width) <= 1 && Math.abs(rect.bottom - size.height) <= 1
    }, size)).toBe(true)
    await win.evaluate(w => w.unmaximize())
    await expect.poll(() => win.evaluate(w => w.getBounds())).toEqual(original)

    await page.getByRole('button', { name: /环境诊断/ }).click()
    await expect(page.getByRole('heading', { name: /^环境诊断/ })).toBeVisible()
    await expect(page.getByTestId('database-status')).toHaveText('SQLite · 结构版本 2')
    for (const kind of ['codex', 'claude']) await expect(page.getByTestId(`agent-${kind}`)).toContainText('未检测到')
    expect(await page.evaluate(() => ({
      require: typeof globalThis.require,
      process: typeof globalThis.process,
      bridge: Object.keys(window.forgeDesk),
      csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
    }))).toMatchObject({ require: 'undefined', process: 'undefined', bridge: ['updates', 'copyText', 'appearance', 'codex', 'codexSandbox', 'claude', 'getDiagnostics', 'getLogs', 'clearLogs'], csp: expect.stringContaining("default-src 'none'") })

    const result = await application.evaluate(async ({ app, BrowserWindow }, expectedProfile) => {
      const { createRequire } = process.getBuiltinModule('node:module')!
      const path = process.getBuiltinModule('node:path')!
      if (app.getPath('userData') !== expectedProfile) throw new Error('Smoke profile was not isolated')
      const secondWindow = new BrowserWindow({
        show: false,
        webPreferences: {
          nodeIntegration: false, contextIsolation: true, sandbox: true,
          preload: path.join(app.getAppPath(), 'out/preload/index.cjs'),
        },
      })
      try {
        await secondWindow.loadFile(path.join(app.getAppPath(), 'out/renderer/index.html'))
        const updateRejection = await secondWindow.webContents.executeJavaScript(
          'window.forgeDesk.updates.check().then(() => "accepted", (error) => error.message)',
        )
        if (!updateRejection.includes('Invalid updates request')) throw new Error('Unexpected window could check for updates')
        const rejection = await secondWindow.webContents.executeJavaScript(
          'window.forgeDesk.getDiagnostics().then(() => "accepted", (error) => error.message)',
        )
        if (typeof rejection !== 'string' || !rejection.includes('Invalid diagnostics request')) {
          throw new Error('Diagnostics IPC did not reject an unexpected window')
        }
        const codexRejection = await secondWindow.webContents.executeJavaScript(
          'window.forgeDesk.codex.snapshot().then(() => "accepted", (error) => error.message)',
        )
        if (typeof codexRejection !== 'string' || !codexRejection.includes('Invalid Codex request')) {
          throw new Error('Codex IPC did not reject an unexpected window')
        }
        const sandboxRejection = await secondWindow.webContents.executeJavaScript(
          'window.forgeDesk.codexSandbox.configure().then(() => "accepted", (error) => error.message)',
        )
        if (typeof sandboxRejection !== 'string' || !sandboxRejection.includes('Invalid Codex sandbox request')) {
          throw new Error('Codex sandbox IPC did not reject an unexpected window')
        }
        const claudeRejection = await secondWindow.webContents.executeJavaScript(
          'window.forgeDesk.claude.snapshot().then(() => "accepted", (error) => error.message)',
        )
        if (typeof claudeRejection !== 'string' || !claudeRejection.includes('Invalid Claude request')) {
          throw new Error('Claude IPC did not reject an unexpected window')
        }
      } finally { secondWindow.destroy() }
      const requireApp = createRequire(path.join(app.getAppPath(), 'package.json'))
      const Database: typeof import('better-sqlite3') = requireApp('better-sqlite3')
      const db = new Database(path.join(expectedProfile, 'forgedesk.sqlite3'), { fileMustExist: true })
      try { db.prepare('INSERT INTO app_settings VALUES (?, ?, ?)').run('smoke', 'persisted', 1) }
      finally { db.close() }
      const pty: typeof import('node-pty') = requireApp('node-pty')
      const cmd = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'cmd.exe')
      return new Promise<string>((resolve, reject) => {
        const terminal = pty.spawn(cmd, ['/d', '/c', 'echo FORGEDESK_PTY_OK'], { cwd: expectedProfile, env: process.env })
        let output = ''
        const timeout = setTimeout(() => { terminal.kill(); reject(new Error('PTY probe timed out')) }, 10_000)
        terminal.onData((chunk) => { output += chunk })
        terminal.onExit(({ exitCode }) => {
          clearTimeout(timeout)
          if (exitCode !== 0) reject(new Error(`PTY probe exited with code ${exitCode}`))
          else resolve(output)
        })
      })
    }, profile)
    expect(result).toContain('FORGEDESK_PTY_OK')
  } finally { await application.close() }

  const reopened = await launch()
  try {
    const page = await reopened.firstWindow()
    await page.getByRole('button', { name: /环境诊断/ }).click()
    await expect(page.getByTestId('database-status')).toHaveText('SQLite · 结构版本 2')
    const value = await reopened.evaluate(({ app }, expectedProfile) => {
      const { createRequire } = process.getBuiltinModule('node:module')!
      const path = process.getBuiltinModule('node:path')!
      const requireApp = createRequire(path.join(app.getAppPath(), 'package.json'))
      const Database: typeof import('better-sqlite3') = requireApp('better-sqlite3')
      const db = new Database(path.join(expectedProfile, 'forgedesk.sqlite3'), { readonly: true, fileMustExist: true })
      try { return db.prepare('SELECT value FROM app_settings WHERE key = ?').pluck().get('smoke') }
      finally { db.close() }
    }, profile)
    expect(value).toBe('persisted')
  } finally { await reopened.close() }
})

test('packaged window probes both real CLI versions', async ({}, testInfo) => {
  test.skip(process.env.FORGEDESK_SMOKE_REAL_CLI !== '1', 'Requires both CLIs available on the host')
  const application = await _electron.launch({ executablePath, args: [`--user-data-dir=${testInfo.outputPath('profile')}`] })
  try {
    const page = await application.firstWindow()
    await page.getByRole('button', { name: /环境诊断/ }).click()
    for (const kind of ['codex', 'claude']) {
      await expect(page.getByTestId(`agent-${kind}`)).toContainText(/可用 · \d+\.\d+\.\d+/, { timeout: 12_000 })
    }
  } finally { await application.close() }
})
