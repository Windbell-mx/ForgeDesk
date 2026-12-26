import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { _electron, expect, test } from '@playwright/test'

const executablePath = resolve(process.env.FORGEDESK_SMOKE_EXE ?? 'release/win-unpacked/ForgeDesk.exe')

test('checks both agents and updates only the confirmed global npm package', async ({}, info) => {
  test.skip(process.platform !== 'win32', 'Windows npm layout')
  const prefix = info.outputPath('fixture npm')
  const bin = join(prefix, 'node_modules/npm/bin')
  await mkdir(bin, { recursive: true })
  await copyFile(process.execPath, join(prefix, 'node.exe'))
  for (const [kind, name, entry] of [['codex', '@openai/codex', 'bin/codex.js'], ['claude', '@anthropic-ai/claude-code', 'cli.js']] as const) {
    const root = join(prefix, 'node_modules', name)
    await mkdir(join(root, 'bin'), { recursive: true })
    await writeFile(join(prefix, `${kind}.cmd`), 'exit /b 1')
    await writeFile(join(root, 'package.json'), JSON.stringify({ name, bin: { [kind]: entry } }))
    await writeFile(join(root, entry), `console.log('1.0.0')`)
  }
  await writeFile(join(bin, 'npm-cli.js'), `
    const fs = require('node:fs'), path = require('node:path')
    const root = path.resolve(__dirname, '../../..')
    const args = process.argv.slice(2)
    if (args[0] === 'prefix') console.log(fs.existsSync(path.join(root, 'mismatch')) ? path.dirname(root) : root)
    else {
      fs.writeFileSync(path.join(root, 'invoked.json'), JSON.stringify(args))
      if (args.at(-1) === '@openai/codex@1.1.0')
        fs.writeFileSync(path.join(root, 'node_modules/@openai/codex/bin/codex.js'), "console.log('1.1.0')")
    }
  `)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'path'))
  const app = await _electron.launch({ executablePath, args: [`--user-data-dir=${info.outputPath('profile')}`], env: { ...env, Path: prefix } })
  try {
    await app.evaluate(({ session, dialog }) => {
      session.defaultSession.fetch = async (input, init) => {
        if (init?.credentials !== 'omit' || init.redirect !== 'error') throw new Error('Invalid fetch')
        const url = String(input)
        const name = url === 'https://registry.npmjs.org/@openai%2fcodex/latest' ? '@openai/codex' :
          url === 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest' ? '@anthropic-ai/claude-code' : null
        return Response.json({ name, version: '1.1.0' })
      }
      let count = 0
      dialog.showMessageBox = async () => ({ response: count++ === 0 ? 0 : 1, checkboxChecked: false })
    })
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '软件更新' }).click()
    const card = page.getByRole('region', { name: 'Agent CLI' })
    await card.getByRole('button', { name: '检查 CLI 更新' }).click()
    const update = card.getByRole('button', { name: '更新 Codex CLI' })
    await expect(update).toBeEnabled()
    await expect(card.getByRole('button', { name: '更新 Claude Code CLI' })).toBeEnabled()
    await update.click()
    await expect(update).toBeEnabled()
    await expect(readFile(join(prefix, 'invoked.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await update.click()
    await expect(card).toContainText('更新成功')
    await expect(card).toContainText('Codex CLI v1.1.0')
    const args = JSON.parse(await readFile(join(prefix, 'invoked.json'), 'utf8'))
    expect(args.slice(0, 4)).toEqual(['install', '--global', '--prefix', prefix])
    expect(args.at(-1)).toBe('@openai/codex@1.1.0')
    await writeFile(join(prefix, 'mismatch'), '')
    await card.getByRole('button', { name: '更新 Claude Code CLI' }).click()
    await expect(card).toContainText('未找到匹配此安装目录的全局 npm')
    expect(JSON.parse(await readFile(join(prefix, 'invoked.json'), 'utf8')).at(-1)).toBe('@openai/codex@1.1.0')
    await rename(join(prefix, 'mismatch'), join(prefix, 'matched'))
    await card.getByRole('button', { name: '更新 Claude Code CLI' }).click()
    await expect(card).toContainText('未更新到目标版本')
    await expect(card).toContainText('Claude Code CLI v1.0.0')
    expect(JSON.parse(await readFile(join(prefix, 'invoked.json'), 'utf8')).at(-1)).toBe('@anthropic-ai/claude-code@1.1.0')
  } finally { await app.close() }
})
