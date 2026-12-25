import { execFile } from 'node:child_process'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openWorkspaceTerminal } from '../../src/main/workspace-tools'

vi.mock('node:child_process', () => ({
  execFile: vi.fn((_file, _args, _options, done) => done(null)),
}))

it.skipIf(process.platform !== 'win32')('starts a separate PowerShell with the workspace as data, not shell syntax', async () => {
  const cwd = await mkdtemp(join(tmpdir(), "ForgeDesk 空格 & ' $-"))
  try {
    await openWorkspaceTerminal(cwd)
    expect(execFile).toHaveBeenCalledWith(
      expect.stringMatching(/WindowsPowerShell\\v1\.0\\powershell\.exe$/i),
      expect.arrayContaining([expect.stringContaining('Start-Process')]),
      expect.objectContaining({ cwd, env: expect.objectContaining({ FORGEDESK_TERMINAL_CWD: cwd }), windowsHide: true }), expect.any(Function),
    )
    expect(vi.mocked(execFile).mock.calls[0]![1]?.toString()).not.toContain(cwd)
  } finally { await rmdir(cwd) }
  await expect(openWorkspaceTerminal(cwd)).rejects.toThrow()
  expect(execFile).toHaveBeenCalledOnce()
})
