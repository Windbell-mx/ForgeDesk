import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { commitGitChanges, getGitStatus, pushGitBranch, stageGitFiles } from '../../src/main/workspace-tools'

let directory: string
let cwd: string
let remote: string
async function git(...args: string[]) {
  return (await promisify(execFile)('git', args, { cwd, windowsHide: true })).stdout.trim()
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'forgedesk-git-'))
  cwd = join(directory, '工作区')
  remote = join(directory, 'remote.git')
  await mkdir(cwd)
  await git('init', '-b', 'main')
  await git('config', 'user.name', 'ForgeDesk Test')
  await git('config', 'user.email', 'test@example.com')
  await git('config', 'commit.gpgSign', 'false')
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

it('stages literal selections, including deleted paths and edits after a rename', async () => {
  await mkdir(join(cwd, 'old'))
  await writeFile(join(cwd, 'old', 'deleted'), 'gone')
  await writeFile(join(cwd, 'before'), 'unchanged first line\n')
  await git('add', '-A')
  await git('commit', '-m', 'base')
  await rm(join(cwd, 'old'), { recursive: true })
  await git('mv', 'before', 'after')
  await writeFile(join(cwd, 'after'), 'unchanged first line\nafter')
  await writeFile(join(cwd, '测试 [1].txt'), 'selected')
  await writeFile(join(cwd, '测试 1.txt'), 'unselected')
  await expect(stageGitFiles(cwd, ['after', '../outside'])).rejects.toThrow('失效')
  const status = await stageGitFiles(cwd, ['old/deleted', 'after', '测试 [1].txt'])
  expect(status.stagedCount).toBe(3)
  expect(status.changes.filter(change => !change.staged).map(change => change.path)).toEqual(['测试 1.txt'])
  expect(await git('show', ':after')).toBe('unchanged first line\nafter')
})

it('stages more than 500 paths in one operation without including later additions', async () => {
  const paths = Array.from({ length: 501 }, (_, i) => 'long-file-name-'.repeat(5) + i + '.txt')
  await Promise.all(paths.map(path => writeFile(join(cwd, path), 'file')))
  const status = await getGitStatus(cwd)
  await writeFile(join(cwd, 'later.txt'), 'later')
  const staged = await stageGitFiles(cwd, status.changes.map(change => change.path))
  expect(staged.stagedCount).toBe(paths.length)
  expect(staged.changes.find(change => change.path === 'later.txt')?.untracked).toBe(true)
}, 15_000)

it('keeps the local commit on failure, then publishes it and tracks origin on retry', async () => {
  await writeFile(join(cwd, 'file'), 'one')
  await stageGitFiles(cwd, ['file'])
  expect((await commitGitChanges(cwd, 'first')).stagedCount).toBe(0)
  const first = await git('rev-parse', 'HEAD')
  await expect(pushGitBranch(cwd, 'main')).rejects.toThrow('origin')
  await git('init', '--bare', remote)
  await git('remote', 'add', 'origin', remote)
  await expect(pushGitBranch(cwd, 'other')).rejects.toThrow('分支已切换')
  expect(await pushGitBranch(cwd, 'main')).toBe('origin/main')
  expect(await git('rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/main')
  expect(await git('-C', remote, 'rev-parse', 'refs/heads/main')).toBe(first)
  await git('checkout', '--detach')
  await expect(pushGitBranch(cwd, 'detached')).rejects.toThrow('切换到分支')
}, 15_000)

it('uses the configured upstream and never force pushes divergent commits', async () => {
  await git('init', '--bare', remote)
  await git('remote', 'add', 'team', remote)
  await git('commit', '--allow-empty', '-m', 'base')
  await git('push', '-u', 'team', 'main:topic')
  await git('commit', '--allow-empty', '-m', 'remote work')
  expect(await pushGitBranch(cwd, 'main')).toBe('team/topic')
  const published = await git('rev-parse', 'HEAD')
  await git('commit', '--amend', '--allow-empty', '-m', 'diverged')
  await expect(pushGitBranch(cwd, 'main')).rejects.toThrow('先拉取')
  expect(await git('-C', remote, 'rev-parse', 'refs/heads/topic')).toBe(published)
}, 15_000)
