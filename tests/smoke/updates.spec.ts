import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { _electron, expect, test } from '@playwright/test'
import { RELEASES_URL } from '../../src/shared/updates'

const executablePath = resolve(process.env.FORGEDESK_SMOKE_EXE ?? 'release/win-unpacked/ForgeDesk.exe')
const version: string = JSON.parse(readFileSync('package.json', 'utf8')).version

test('portable upgrade keeps preferences and stops advertising the installed release', async ({}, testInfo) => {
  const previous = process.env.FORGEDESK_PREVIOUS_EXE
  test.skip(process.platform !== 'win32' || !previous, 'Requires a previous Windows portable build')
  if (!previous) return
  const args = [`--user-data-dir=${testInfo.outputPath('upgrade-profile')}`]
  for (const path of [resolve(previous), executablePath]) {
    const app = await _electron.launch({ executablePath: path, args })
    try {
      await app.evaluate(({ session }, url) => {
        session.defaultSession.fetch = async () => new Response(
          `<feed xmlns="http://www.w3.org/2005/Atom"><entry><link rel="alternate" href="${url}"/></entry></feed>`)
      }, `${RELEASES_URL}/tag/v${version}`)
      const page = await app.firstWindow()
      const prompt = page.getByRole('button', { name: `发现新版本 v${version}` })
      const settings = page.getByRole('dialog', { name: '设置' })
      const automatic = settings.getByRole('checkbox', { name: '自动检查更新' })
      if (path !== executablePath) {
        await expect(prompt).toBeVisible({ timeout: 10000 })
        await prompt.click()
        await automatic.uncheck()
      } else {
        await page.getByRole('button', { name: '设置', exact: true }).click()
        await settings.getByRole('button', { name: '软件更新' }).click()
        await expect(settings.getByText(`ForgeDesk v${version}`, { exact: true })).toBeVisible()
        await expect(automatic).not.toBeChecked()
        await settings.getByRole('button', { name: '检查更新', exact: true }).click()
        await expect(settings.getByRole('status')).toHaveText('当前已是最新版本')
        await expect(prompt).toHaveCount(0)
      }
    } finally { await app.close() }
  }
})

test('checks official releases, notifies without interrupting, and remembers opt-out', async ({}, testInfo) => {
  test.skip(process.platform !== 'win32', 'Windows x64 unpacked build')
  const app = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${testInfo.outputPath('profile')}`],
  })
  try {
    expect(await app.evaluate(({ app }) => app.getVersion())).toBe(version)
    await app.evaluate(({ session, shell, app }, url) => {
      const feed = (tag?: string) => `<feed xmlns="http://www.w3.org/2005/Atom">${tag ?
        `<entry><link rel="alternate" href="${url}/tag/${tag}"/></entry>` : ''}</feed>`
      const replies = [feed('v99.1.0'), feed(), '<html/>', feed(`v${app.getVersion()}`)]
      session.defaultSession.fetch = async (input, init) => {
        if (input !== `${url}.atom` || init?.credentials !== 'omit') throw new Error('Unexpected request')
        const body = replies.shift()
        return new Response(body, { status: body ? 200 : 503 })
      }
      shell.openExternal = async target => { process.env.FORGEDESK_TEST_RELEASE_URL = target }
    }, RELEASES_URL)
    const page = await app.firstWindow()
    const prompt = page.getByRole('button', { name: '发现新版本 v99.1.0' })
    await expect(prompt).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await prompt.click()
    const settings = page.getByRole('dialog', { name: '设置' })
    const status = settings.getByRole('status')
    await expect(status).toHaveText('发现新版本 v99.1.0')
    await settings.getByRole('button', { name: '前往 GitHub 下载' }).click()
    await expect.poll(() => app.evaluate(() => process.env.FORGEDESK_TEST_RELEASE_URL)).toBe(RELEASES_URL)
    await settings.getByRole('checkbox', { name: '自动检查更新' }).uncheck()
    const check = settings.getByRole('button', { name: '检查更新', exact: true })
    await check.click()
    await expect(status).toHaveText('官方仓库暂未发布版本')
    await check.click()
    await expect(status).toContainText('未能获取版本信息')
    await check.click()
    await expect(status).toHaveText('当前已是最新版本')
    await check.click()
    await expect(status).toContainText('未能获取版本信息')
    await page.reload()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await settings.getByRole('button', { name: '软件更新' }).click()
    await expect(settings.getByRole('checkbox', { name: '自动检查更新' })).not.toBeChecked()
    await expect(status).toHaveText('尚未检查更新')
  } finally { await app.close() }
})
