import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findLauncher, parseVersion, pathDirectories } from '../../src/main/cli'

const roots: string[] = []
let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'forgedesk-cli-test-'))
  roots.push(directory)
})
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('CLI detection', () => {
  it('ignores empty and relative PATH entries', () => {
    expect(pathDirectories(['.', '', `"${directory}"`, directory, 'other'].join(delimiter))).toEqual([directory])
  })

  it('reports missing launchers', async () => {
    expect(await findLauncher('codex', [directory])).toBeUndefined()
  })

  it('prefers an executable over a shim in the same PATH directory', async () => {
    const executable = join(directory, 'codex.exe')
    await writeFile(executable, '')
    await writeFile(join(directory, 'codex.cmd'), '')
    expect(await findLauncher('codex', [directory])).toEqual({ executable, args: [], path: executable })
  })

  it('uses the allowlisted npm entry without invoking the shim', async () => {
    const npm = join(directory, 'node_modules', '@openai', 'codex')
    const bin = join(npm, 'bin')
    await mkdir(bin, { recursive: true })
    const node = join(directory, 'node.exe')
    const entry = join(bin, 'codex.js')
    await writeFile(node, '')
    await writeFile(entry, '')
    await writeFile(join(directory, 'codex.cmd'), 'This file should not be executed')
    await writeFile(join(npm, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }))
    expect(await findLauncher('codex', [directory])).toEqual({ executable: node, args: [entry], path: entry, npmPrefix: directory })
  })

  it('does not return a .cmd or a non-allowlisted manifest entry as executable', async () => {
    const shim = join(directory, 'claude.cmd')
    const npm = join(directory, 'node_modules', '@anthropic-ai', 'claude-code')
    await mkdir(npm, { recursive: true })
    await writeFile(shim, '')
    await writeFile(join(npm, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: '../../../custom.exe' } }))
    expect(await findLauncher('claude', [directory])).toEqual({ unsupportedPath: shim })
  })

  it('extracts only a version token, not raw process output', () => {
    expect(parseVersion('codex-cli 0.174.0\n')).toBe('0.174.0')
    expect(parseVersion('2.1.337 (Claude Code)')).toBe('2.1.337')
    expect(parseVersion('Permission denied')).toBeUndefined()
  })
})
