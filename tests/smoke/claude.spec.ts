import { mkdir, stat, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { _electron, expect, test, type ElectronApplication } from '@playwright/test'

const executablePath = resolve(process.env.FORGEDESK_SMOKE_EXE ?? 'release/win-unpacked/ForgeDesk.exe')

// Real local Claude Code, synthetic loopback responses. No host credentials, user settings or paid requests.
test('Claude Code streams, resumes a native conversation after restart and interrupts an outstanding request', async ({}, info) => {
  test.skip(process.platform !== 'win32' || process.env.FORGEDESK_SMOKE_CLAUDE_LOOPBACK !== '1', 'Requires a local Claude Code CLI')
  test.setTimeout(90_000)
  const profile = info.outputPath('profile')
  const home = info.outputPath('isolated-home')
  const cwd = info.outputPath('Claude workspace')
  const config = info.outputPath('claude-config')
  await Promise.all([home, cwd, config].map(dir => mkdir(dir, { recursive: true })))
  await writeFile(resolve(config, 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash'] } }))
  const command = 'mkdir forge-approved && echo FORGE_BASH_OUTPUT'
  const rejectedCommand = 'mkdir forge-rejected'
  const exists = (name: string) => stat(resolve(cwd, name)).then(() => true, () => false)
  let resumed = false
  let stalled = false
  function event(res: ServerResponse, type: string, fields: object = {}) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  }
  const server = createServer((req, res) => {
    if (!req.url?.startsWith('/v1/messages') || req.method !== 'POST') { res.writeHead(404).end(); return }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const followUp = body.includes('FORGE_SECOND')
      const payload = JSON.parse(body) as { messages: Array<{ content: unknown }> }
      const last = JSON.stringify(payload.messages.at(-1)?.content ?? '')
      const bash = last.includes('FORGE_APPROVE') ? command : last.includes('FORGE_DECLINE') ? rejectedCommand : ''
      if (followUp && body.includes('FORGE_FIRST') && body.includes('LOCAL_REPLY')) resumed = true
      const model = 'claude-sonnet-4-6'
      const message = { id: `msg_test_${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null,
        stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      event(res, 'message_start', { message })
      if (bash) {
        event(res, 'content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${Date.now()}`, name: 'Bash', input: {} } })
        event(res, 'content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: bash, description: 'Loopback approval test' }) } })
        event(res, 'content_block_stop', { index: 0 })
        event(res, 'message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } })
        event(res, 'message_stop')
        res.end()
        return
      }
      event(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      const delta = (text: string) => event(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
      if (body.includes('FORGE_INTERRUPT')) { stalled = true; delta('WAITING_LOCAL'); return }
      delta(followUp ? 'RESUMED' : 'LOCAL')
      setTimeout(() => {
        if (res.destroyed) return
        delta('_REPLY')
        event(res, 'content_block_stop', { index: 0 })
        event(res, 'message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } })
        event(res, 'message_stop')
        res.end()
      }, 1000)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No loopback port')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|comspec|windir|temp|tmp|programfiles|programfiles\(x86\)|programdata|processor_architecture)$/i.test(key)))
  const launch = () => _electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], env: {
    ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: 'test-only-placeholder',
  } })
  const prepare = async (app: ElectronApplication) => {
    await app.evaluate(({ dialog }, cwd) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [cwd] })
      dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
    }, cwd)
    return app.firstWindow()
  }
  let app: ElectronApplication | undefined
  try {
    app = await launch()
    const page = await prepare(app)
    const selector = page.getByRole('combobox', { name: '切换助手' })
    const draft = page.getByRole('textbox', { name: '任务内容' })
    await draft.fill('Codex draft')
    await selector.selectOption('claude')
    await expect(draft).toHaveValue('')
    await page.getByRole('button', { name: '新建会话' }).click()
    await expect(page.getByTestId('claude-status')).toHaveText('就绪', { timeout: 12000 })
    await draft.fill('FORGE_FIRST')
    await draft.press('Enter')
    const progress = page.getByTestId('turn-progress')
    const userMessage = page.getByTestId('claude-timeline').getByRole('article', { name: '你的消息' })
    await expect(userMessage.locator('.message-text')).toHaveText('FORGE_FIRST')
    await expect(userMessage.locator('time')).toBeVisible()
    await expect(progress).toBeInViewport({ ratio: 1 })
    await expect(progress).toContainText('已用时')
    const reply = page.getByRole('article', { name: 'Claude 回复' })
    await expect(reply.getByText('LOCAL', { exact: true })).toBeVisible({ timeout: 20000 })
    await expect(reply.locator('time')).toBeVisible()
    await expect(selector).toBeDisabled()
    await expect(page.getByTestId('claude-status')).toHaveText('已完成', { timeout: 15000 })
    await expect(progress).toHaveText(/^已完成用时 \d+ 秒$/)
    await expect(reply).toHaveCount(1)
    await expect(reply).toContainText('LOCAL_REPLY')
    await selector.selectOption('codex')
    await expect(draft).toHaveValue('Codex draft')
    await expect(page.getByText('还没有会话')).toBeVisible()
    await selector.selectOption('claude')
    await expect(reply).toBeVisible()
    const approval = page.getByRole('region', { name: 'Claude 审批' })
    await draft.fill('FORGE_APPROVE')
    await draft.press('Enter')
    await expect(approval).toContainText(command, { timeout: 20000 })
    expect(await exists('forge-approved')).toBe(false)
    await approval.getByRole('button', { name: '仅本次批准' }).click()
    const commandDetails = page.getByTestId('command-event').filter({ hasText: command })
    await expect(commandDetails.locator('summary small')).toHaveText('已完成', { timeout: 20000 })
    await commandDetails.locator('summary').click()
    await expect(commandDetails.locator('pre').last()).toHaveText(/FORGE_BASH_OUTPUT/)
    expect(await exists('forge-approved')).toBe(true)
    await expect(page.getByTestId('claude-status')).toHaveText('已完成', { timeout: 12000 })
    await draft.fill('FORGE_DECLINE')
    await draft.press('Enter')
    await expect(approval).toContainText(rejectedCommand, { timeout: 20000 })
    await approval.getByRole('button', { name: '拒绝' }).click()
    await expect(page.getByTestId('command-event').filter({ hasText: rejectedCommand }).locator('summary small')).toHaveText('已拒绝')
    await expect(page.getByTestId('claude-status')).toHaveText('已完成', { timeout: 12000 })
    expect(await exists('forge-rejected')).toBe(false)
    await app.close()
    app = await launch()
    const reopened = await prepare(app)
    await reopened.getByRole('navigation', { name: '历史会话' }).getByTitle(cwd, { exact: true }).click()
    const timeline = reopened.getByTestId('claude-timeline')
    await expect(timeline).toContainText('LOCAL_REPLY', { timeout: 12000 })
    await expect(timeline.locator('.turn-stats').first()).toContainText('Token')
    const historicalCommand = reopened.getByTestId('command-event').filter({ hasText: command })
    await historicalCommand.locator('summary').click()
    await expect(historicalCommand.locator('pre').last()).toHaveText(/FORGE_BASH_OUTPUT/)
    const next = reopened.getByRole('textbox')
    await next.fill('FORGE_SECOND')
    await next.press('Enter')
    await expect(timeline).toContainText('RESUMED_REPLY', { timeout: 20000 })
    expect(resumed).toBe(true)
    await expect(reopened.getByTestId('claude-status')).toHaveText('已完成', { timeout: 12000 })
    await next.fill('FORGE_INTERRUPT')
    await next.press('Enter')
    await expect.poll(() => stalled, { timeout: 15000 }).toBe(true)
    await reopened.getByRole('button', { name: '中断任务' }).click()
    await expect(reopened.getByTestId('claude-status')).toHaveText('已中断', { timeout: 10000 })
    await expect(reopened.getByTestId('turn-progress')).toHaveText(/^已中断用时 \d+ 秒$/)
  } finally {
    server.closeAllConnections()
    server.close()
    await app?.close()
  }
})
