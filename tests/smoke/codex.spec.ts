import { execFile } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { _electron, expect, test, type ElectronApplication, type Page, type TestInfo } from '@playwright/test'

const executablePath = resolve(process.env.FORGEDESK_SMOKE_EXE ?? 'release/win-unpacked/ForgeDesk.exe')
const csc = join(process.env.SystemRoot ?? 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
test.skip(process.platform !== 'win32', 'Windows x64 unpacked build')

async function pickDirectory(application: ElectronApplication, page: Page, cwd: string) {
  // Replace only the native directory picker; production IPC, preload, app-server, and UI paths still run.
  await application.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, cwd)
  await page.getByRole('button', { name: '新建会话' }).click()
  await expect(page.getByTestId('codex-status')).toHaveText('就绪')
}

async function reopen(page: Page, cwd: string) {
  const history = page.getByRole('navigation', { name: '历史会话' })
  const session = history.getByTitle(cwd, { exact: true })
  await session.click()
  await expect(session).toHaveAttribute('aria-current', 'true')
}

// Run both real PowerShell processes, but hide the console and record its final location before exiting.
async function probeTerminal(application: ElectronApplication, output: string) {
  await application.evaluate((_, file) => {
    process.env.FORGEDESK_TEST_LOCATIONS = file
    const { ChildProcess } = process.getBuiltinModule('node:child_process')!
    const proto = ChildProcess.prototype as unknown as { spawn(options: { file: string; args: string[] }): number }
    const spawn = proto.spawn
    proto.spawn = function (options) {
      const script = options.args.at(-1)
      if (/powershell\.exe$/i.test(options.file) && script?.startsWith('Start-Process ')) {
        if (!script.endsWith("'") || !script.includes("'-NoExit','-Command','")) throw new Error('Unexpected terminal launcher')
        // Simulate a terminal host overriding the directory before the shell initializes.
        options.args[options.args.length - 1] = script.slice(0, -1)
          .replace("'-NoExit','-Command','", "'-NonInteractive','-Command','Set-Location -LiteralPath $PSHOME; ") +
          "; [IO.File]::AppendAllText($env:FORGEDESK_TEST_LOCATIONS, $PWD.ProviderPath + [Environment]::NewLine)' -WindowStyle Hidden -Wait"
      }
      return spawn.call(this, options)
    }
  }, output)
}

async function submit(page: Page, text: string) {
  await page.getByRole('textbox', { name: '任务内容' }).fill(text)
  await page.getByRole('button', { name: '发送任务' }).click()
}

async function prepareFixture(info: TestInfo, gitDirectory = '') {
  test.skip(!(await access(csc).then(() => true, () => false)), 'Windows .NET Framework 4.x C# compiler required for the protocol fixture')
  const profile = info.outputPath('profile')
  const fixture = info.outputPath('fixture')
  const cwd = info.outputPath('workspace 空格')
  await Promise.all([mkdir(fixture, { recursive: true }), mkdir(cwd, { recursive: true })])
  await promisify(execFile)(csc, ['/nologo', '/target:exe', '/r:System.Web.Extensions.dll', `/out:${join(fixture, 'codex.exe')}`,
    resolve('tests/fixtures/CodexProtocolFixture.cs')], { windowsHide: true, timeout: 10_000 })
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'path'))
  const env = { ...cleanEnv, Path: [fixture, join(process.env.SystemRoot ?? 'C:/Windows', 'System32'), gitDirectory].filter(Boolean).join(';'), FORGEDESK_FIXTURE_HOME: fixture }
  const launch = () => _electron.launch({ executablePath, env, args: [`--user-data-dir=${profile}`] })
  return { launch, cwd }
}

test('Git panel selects all, retries a failed push and publishes the next commit', async ({}, info) => {
  const executable = (await promisify(execFile)('where.exe', ['git.exe'])).stdout.split(/\r?\n/)[0]!
  const { launch, cwd } = await prepareFixture(info, dirname(executable))
  const remote = info.outputPath('remote.git')
  const git = async (...args: string[]) => (await promisify(execFile)(executable, args, { cwd, windowsHide: true })).stdout.trim()
  await git('init', '-b', 'main')
  await git('config', 'user.name', 'ForgeDesk Test')
  await git('config', 'user.email', 'test@example.com')
  await git('config', 'commit.gpgSign', 'false')
  await git('init', '--bare', remote)
  await writeFile(join(cwd, 'one.txt'), 'one')
  await writeFile(join(cwd, 'two.txt'), 'two')
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await pickDirectory(app, page, cwd)
    await page.getByRole('button', { name: '显示工作区侧栏' }).click()
    await page.getByRole('button', { name: /^Git/ }).click()
    const all = page.getByRole('checkbox', { name: '全选待暂存更改' })
    const stage = page.getByRole('button', { name: '暂存所选' })
    const submit = page.getByRole('button', { name: '提交并推送' })
    const panel = page.locator('.workspace-panel')
    await all.check()
    await expect(panel.locator('.git-changes input:checked')).toHaveCount(2)
    await page.getByRole('checkbox', { name: '暂存 one.txt' }).uncheck()
    await expect(all).toBeChecked({ indeterminate: true })
    await all.check()
    await all.uncheck()
    await expect(stage).toBeDisabled()
    await all.check()
    await stage.click()
    await expect(panel.getByText('已暂存', { exact: true })).toHaveCount(2)
    await page.getByLabel(/提交信息/).fill('first')
    await submit.click()
    await expect(panel.getByRole('alert')).toContainText('已提交到本地，推送未完成')
    await git('remote', 'add', 'origin', remote)
    await page.getByRole('button', { name: '推送', exact: true }).click()
    await expect(panel.getByRole('status')).toHaveText('已推送到 origin/main')
    await writeFile(join(cwd, 'one.txt'), 'edited')
    await panel.getByTitle('刷新 Git 状态').click()
    await all.check()
    await stage.click()
    await page.getByLabel(/提交信息/).fill('second')
    await submit.click()
    await expect(panel.getByRole('status')).toHaveText('已推送到 origin/main')
    expect(await git('-C', remote, 'log', '--format=%s', 'main')).toBe('second\nfirst')
    expect(await git('-C', remote, 'show', 'main:one.txt')).toBe('edited')
  } finally { await app.close() }
})

test('workbench keeps editors and independent PowerShell processes across tabs and workspaces', async ({}, info) => {
  const { launch, cwd } = await prepareFixture(info)
  const other = info.outputPath('另一个 [2] & project')
  await mkdir(other)
  await writeFile(join(cwd, 'one.txt'), 'original')
  await writeFile(join(cwd, 'two.txt'), 'second')
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await pickDirectory(app, page, cwd)
    const tabs = page.getByRole('navigation', { name: '工作台标签' })
    const tab = (name: string) => tabs.getByRole('button', { name, exact: true })
    await page.getByRole('button', { name: '显示工作区侧栏' }).click()
    await page.locator('.file-list').getByText('one.txt').click()
    const editor = page.getByRole('textbox', { name: '编辑 one.txt' })
    await editor.fill('draft')
    await page.locator('.file-list').getByText('two.txt').click()
    await expect(page.getByRole('textbox', { name: '编辑 two.txt' })).toHaveValue('second')
    await page.locator('.file-list').getByText('one.txt').click()
    await expect(editor).toHaveValue('draft')
    await expect(tabs.locator('i[title="未保存"]')).toHaveCount(1)
    await page.evaluate(() => { window.confirm = () => false })
    await tab('关闭 one.txt').click()
    await expect(editor).toHaveValue('draft')
    await editor.press('Control+s')
    await expect.poll(() => readFile(join(cwd, 'one.txt'), 'utf8')).toBe('draft')
    const create = page.getByRole('button', { name: '在工作目录打开终端' })
    const screen = page.locator('.terminal-host:visible .xterm-rows')
    async function command(text: string) {
      await expect(page.locator('.terminal-host:visible textarea')).toBeFocused()
      await page.keyboard.type(text)
      await page.keyboard.press('Enter')
    }
    await create.click()
    await expect(screen).toContainText('PS ', { timeout: 10000 })
    await command("$n=41; Start-Sleep -Milliseconds 500; 'DONE'+($n+1)")
    await tab('对话').click()
    await expect(page.getByRole('textbox', { name: '任务内容' })).toBeVisible()
    await create.click()
    await expect(screen).toContainText('PS ')
    await command("'SHELL'+[int]$n")
    await expect(screen).toContainText('SHELL0')
    await tab('PowerShell 1').click()
    await expect(screen).toContainText('DONE42')
    await command("'DIR'+(Split-Path -Leaf $PWD)")
    await expect(screen).toContainText('DIRworkspace 空格')
    const width = await screen.evaluate(el => el.clientWidth)
    await page.getByRole('button', { name: '收起侧栏' }).click()
    await expect.poll(() => screen.evaluate(el => el.clientWidth)).toBeGreaterThan(width)
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await tab('PowerShell 1').click()
    await command('Start-Sleep -Seconds 20')
    await expect(screen).toContainText('Start-Sleep -Seconds 20')
    await page.keyboard.press('Control+c')
    await command("'PROC'+$PID")
    await expect(screen).toContainText(/PROC\d+/)
    const pid = Number((await screen.textContent())!.match(/PROC(\d+)/)![1])
    await pickDirectory(app, page, other)
    await expect(tab('PowerShell 1')).toHaveCount(0)
    await expect(page.evaluate(path => window.forgeDesk.codex.workspace.write('one.txt', 'wrong', path), cwd)).rejects.toThrow('工作目录已切换')
    await reopen(page, cwd)
    await tab('PowerShell 1').click()
    await expect(screen).toContainText('DONE42')
    await page.evaluate(() => { window.confirm = () => true })
    await tab('关闭 PowerShell 1').click()
    await expect.poll(() => { try { process.kill(pid, 0); return true } catch { return false } }).toBe(false)
    await tab('PowerShell 2').click()
    await page.keyboard.type("'INPUT'+(4+5)")
    await tab('对话').click()
    await tab('PowerShell 2').click()
    await page.keyboard.press('Enter')
    await expect(screen).toContainText('INPUT9')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect(screen).toContainText(/INPUT9[\s\S]*INPUT9/)
    await page.locator('.terminal-host:visible textarea').evaluate(element => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', "'PASTE'+(5+6)")
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }))
    })
    await page.keyboard.press('Enter')
    await expect(screen).toContainText('PASTE11')
    await command('exit 7')
    await expect(screen).toContainText('退出码：7')
    await tab('关闭 PowerShell 2').click()
    await tab('one.txt').click()
    await expect(editor).toHaveValue('draft')
  } finally {
    await app.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1 })
    await app.close()
  }
})

test('unpacked Codex UI streams, approves, declines, interrupts, and restores history with a protocol fixture', async ({}, info) => {
  const { launch, cwd } = await prepareFixture(info)
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const terminal = page.getByRole('button', { name: '在工作目录打开终端' })
    await expect(terminal).toBeDisabled()
    await expect(page.evaluate(() => window.forgeDesk.codex.workspace.openTerminal())).rejects.toThrow('Select a workspace first')
    // Exercise the real preload and IPC without overwriting the desktop clipboard.
    await app.evaluate(({ clipboard }) => {
      let copied = ''
      clipboard.writeText = async text => { copied = text }
      clipboard.readText = async () => copied
    })
    const expectCopy = async (name: string, expected: string) => {
      const button = page.getByRole('button', { name, exact: true })
      await button.click()
      await expect(button).toHaveText('已复制')
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(expected)
    }
    const draft = page.getByRole('textbox', { name: '任务内容' })
    await page.getByRole('button', { name: '了解项目结构' }).click()
    await expect(draft).toHaveValue(/请阅读当前项目/)
    await expect(page.getByRole('button', { name: '发送任务' })).toBeDisabled()
    await pickDirectory(app, page, cwd)
    await expect(terminal).toBeEnabled()
    await expect(terminal).toHaveAttribute('title', `新建内嵌终端：${cwd}`)
    await expect(draft).toHaveValue(/请阅读当前项目/)
    const timeline = page.getByTestId('codex-timeline')
    await draft.fill('approval sample')
    await draft.press('Shift+Enter')
    await expect(draft).toHaveValue('approval sample\n')
    await draft.press('Enter')
    await expect(page.getByRole('button', { name: '打开沙箱设置' })).toBeVisible()
    await expect(draft).toHaveValue('approval sample\n')
    await expect(timeline.getByRole('article', { name: '你的消息' })).toHaveCount(0)
    await page.getByRole('button', { name: '打开沙箱设置' }).click()
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.getByRole('button', { name: '检测沙箱' }).click()
    await expect(settings.getByText('需要更新', { exact: true })).toBeVisible()
    await settings.getByRole('button', { name: '配置沙箱' }).click()
    await expect(settings.getByText('已就绪', { exact: true })).toBeVisible()
    await settings.getByRole('button', { name: '关闭设置' }).click()
    await expect(draft).toHaveValue('approval sample\n')
    await draft.press('Enter')
    const progress = page.getByTestId('turn-progress')
    await expect(timeline.getByRole('article', { name: '你的消息' })).toHaveText('approval sample')
    await expect(progress).toBeInViewport({ ratio: 1 })
    await expect(progress).toHaveText(/正在启动….*已用时 [12] 秒/)
    await expect(timeline.getByText('FIXTURE_STREAMING')).toHaveCount(0)
    await expect(timeline.getByText('FIXTURE_STREAMING')).toBeVisible()
    await expect(timeline.getByRole('article', { name: '你的消息' })).toHaveCount(1)
    await timeline.getByText('推理摘要', { exact: true }).click()
    await expect(timeline.getByText('FIXTURE_SUMMARY', { exact: true })).toBeVisible()
    await expect(timeline.getByText('FIXTURE_PRIVATE_REASONING', { exact: true })).toHaveCount(0)
    await expect(page.getByTestId('codex-status')).toHaveText('等待审批')
    await expect(timeline.locator('.command-approval').getByRole('region', { name: 'Codex 审批' }).getByText('echo FIXTURE_ONLY')).toBeVisible()
    await expectCopy('复制命令', 'echo FIXTURE_ONLY')
    await expect(timeline.getByText('FIXTURE_DECISION_ACCEPT')).toHaveCount(0)
    await page.getByRole('button', { name: '仅本次批准' }).click()
    const command = timeline.getByTestId('command-event')
    await expect(command.getByText('FIXTURE_COMMAND_OUTPUT')).toBeVisible()
    await expect(timeline.getByText('FIXTURE_DECISION_ACCEPT')).toBeVisible()
    await expect(page.getByTestId('codex-status')).toHaveText('已完成')
    await command.locator('summary').click()
    await expect(command.getByText('退出码：0')).toBeVisible()
    await expectCopy('复制命令', 'echo FIXTURE_ONLY')
    await expectCopy('复制输出', 'FIXTURE_COMMAND_OUTPUT')
    await expectCopy('复制代码', 'if (ready) {\n  run();\n}')
    await expect(progress).toHaveText(/^已完成用时 \d+ 秒$/)

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(650, 550))
    await page.setViewportSize({ width: 650, height: 550 })
    const toggle = page.getByRole('button', { name: '展开侧栏' })
    await toggle.click()
    await expect(page.getByRole('navigation', { name: '历史会话' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(toggle).toBeFocused()
    await submit(page, 'decline sample\n'.repeat(40))
    await expect(page.getByRole('region', { name: 'Codex 审批' })).toBeVisible()
    await expect(draft).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('button', { name: '仅本次批准' })).toBeInViewport()
    await timeline.evaluate(el => { el.scrollTop = 0 })
    await page.getByRole('button', { name: '跳到最新消息' }).click()
    await expect(page.getByRole('button', { name: '仅本次批准' })).toBeInViewport()
    await page.getByRole('button', { name: '拒绝', exact: true }).click()
    await expect(timeline.getByText('FIXTURE_DECISION_DECLINE')).toBeVisible()
    await expect(page.getByTestId('codex-status')).toHaveText('已完成')

    await submit(page, 'interrupt sample')
    await page.getByRole('button', { name: '中断任务' }).click()
    await expect(page.getByTestId('codex-status')).toHaveText('已中断')
  } finally { await app.close() }

  const restarted = await launch()
  try {
    const page = await restarted.firstWindow()
    await reopen(page, cwd)
    const timeline = page.getByTestId('codex-timeline')
    for (const text of ['FIXTURE_DECISION_ACCEPT', 'FIXTURE_DECISION_DECLINE', 'FIXTURE_INTERRUPTED']) {
      await expect(timeline.getByText(text)).toBeVisible()
    }
    await expect(page.getByRole('region', { name: 'Codex 审批' })).toHaveCount(0)
    const locations = info.outputPath('terminal-locations.txt')
    const other = info.outputPath("另一个 [1] & ' $ project")
    await mkdir(other)
    await probeTerminal(restarted, locations)
    const terminal = page.getByRole('button', { name: '打开外部 PowerShell' })
    for (const [index, path] of [cwd, other, cwd].entries()) {
      if (index === 1) await pickDirectory(restarted, page, other)
      if (index === 2) await reopen(page, cwd)
      await expect(terminal).toHaveAttribute('title', `打开外部 PowerShell：${path}`)
      await terminal.click()
      await expect.poll(async () => (await readFile(locations, 'utf8').catch(() => '')).split(/\r?\n/)[index], { timeout: 10_000 }).toBe(path)
    }
  } finally { await restarted.close() }
})

test('unpacked app completes real Codex handshake and opens an empty session after restart without invoking a model', async ({}, info) => {
  test.skip(process.env.FORGEDESK_SMOKE_REAL_CLI !== '1', 'Requires the real local Codex CLI')
  const profile = info.outputPath('profile')
  const codeHome = info.outputPath('empty-codex-home')
  const cwd = info.outputPath('workspace 空格')
  await Promise.all([mkdir(codeHome, { recursive: true }), mkdir(cwd, { recursive: true })])
  const launch = () => _electron.launch({ executablePath, env: { ...process.env, CODEX_HOME: codeHome }, args: [`--user-data-dir=${profile}`] })
  const app = await launch()
  try { await pickDirectory(app, await app.firstWindow(), cwd) }
  finally { await app.close() }
  const restarted = await launch()
  try {
    const page = await restarted.firstWindow()
    await reopen(page, cwd)
    await expect(page.getByTestId('codex-status')).toHaveText('就绪')
    await expect(page.getByText('暂无可显示的记录。')).toBeVisible()
  } finally { await restarted.close() }
})
