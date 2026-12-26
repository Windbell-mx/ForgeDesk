import { describe, expect, it, vi } from 'vitest'
import { checkAgent, readLatest } from '../../src/main/agent-updates'

const codex = { kind: 'codex', status: 'ready', path: 'codex.js', version: '0.9.0', npmPrefix: 'npm' } as const
const fetchLatest = async () => ({ name: '@openai/codex', version: '0.10.0' })

describe('agent updates', () => {
  it('queries a fixed public package and compares versions numerically without downgrading', async () => {
    const fetch = vi.fn(fetchLatest)
    expect(await checkAgent(codex, fetch)).toMatchObject({ available: true, npm: true, latest: '0.10.0' })
    expect(fetch).toHaveBeenCalledWith('https://registry.npmjs.org/@openai%2fcodex/latest')
    for (const version of ['0.10.0', '0.11.0-alpha.1']) {
      expect(await checkAgent({ ...codex, version }, fetch)).toMatchObject({ available: false })
    }
  })

  it('does not offer npm installation for standalone CLIs or fetch for missing ones', async () => {
    const fetch = vi.fn(fetchLatest)
    expect(await checkAgent({ kind: 'codex', status: 'missing' }, fetch)).not.toHaveProperty('available')
    expect(fetch).not.toHaveBeenCalled()
    const native = await checkAgent({ ...codex, npmPrefix: undefined, path: 'codex.exe' }, fetch)
    expect(native).toMatchObject({ available: true, npm: false })
  })

  it('rejects other packages and non-release versions, and retains local information offline', async () => {
    expect(() => readLatest('claude', { name: '@openai/codex', version: '2.0.0' })).toThrow()
    for (const version of ['next', '1.2.3-rc.1', '1.2.3 --global', 'file:foo', '2.3.4\n', 123]) {
      expect(() => readLatest('codex', { name: '@openai/codex', version })).toThrow()
    }
    expect(await checkAgent(codex, async () => { throw new Error('private') })).toMatchObject({ current: '0.9.0', error: true })
  })
})
