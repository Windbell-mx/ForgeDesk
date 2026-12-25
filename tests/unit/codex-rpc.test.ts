import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { CodexRpc, RpcDisconnected, RpcRejected } from '../../src/main/codex-rpc'

function harness() {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const callbacks = { notification: vi.fn(), request: vi.fn(), closed: vi.fn() }
  const sent: Record<string, unknown>[] = []
  stdin.on('data', (chunk: Buffer) => sent.push(JSON.parse(chunk.toString())))
  const rpc = new CodexRpc(stdout, stdin, callbacks)
  return { stdout, stdin, callbacks, sent, rpc }
}

describe('Codex stdio RPC', () => {
  it('handles split UTF-8, CRLF, multiple frames, out-of-order replies and direction-local IDs', async () => {
    const { stdout, rpc, sent, callbacks } = harness()
    const first = rpc.request('initialize', {})
    const second = rpc.request('thread/start', {})
    const firstId = sent[0]?.id
    const secondId = sent[1]?.id
    const frames = Buffer.from(`{"id":"${secondId}","result":{}}\r\n{"method":"delta","params":{"text":"中文"}}\n{"id":"${firstId}","method":"approval"}\n{"id":"${firstId}","result":null}\n`)
    const split = frames.indexOf(Buffer.from('中')) + 1
    stdout.write(frames.subarray(0, split))
    stdout.write(frames.subarray(split))
    await expect(second).resolves.toEqual({})
    await expect(first).resolves.toBeNull()
    expect(callbacks.notification).toHaveBeenCalledWith('delta', { text: '中文' })
    expect(callbacks.request).toHaveBeenCalledWith(firstId, 'approval', {})
    rpc.close()
  })

  it('redacts server errors and keeps the connection available for a subsequent request', async () => {
    const { rpc, sent, stdout } = harness()
    const pending = rpc.request('thread/resume', {})
    stdout.write(`${JSON.stringify({ id: sent[0]?.id, error: { code: -32600, message: 'no rollout found for thread id sensitive-id' } })}\n`)
    await expect(pending).rejects.toMatchObject({ missingRollout: true, message: new RpcRejected({}).message })
    expect(rpc.isOpen).toBe(true)
    rpc.close()
  })

  it.each(['malformed', 'oversize', 'EOF'] as const)('settles all work and closes once on %s', async (fault) => {
    const { rpc, stdout, callbacks } = harness()
    const pending = expect(rpc.request('turn/start', {})).rejects.toBeInstanceOf(RpcDisconnected)
    if (fault === 'malformed') stdout.write('not-json\n')
    else if (fault === 'oversize') stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1, 65))
    else stdout.end()
    await pending
    expect(callbacks.closed).toHaveBeenCalledTimes(1)
    rpc.close()
    expect(callbacks.closed).toHaveBeenCalledTimes(1)
  })

  it('disconnects after a request timeout instead of retrying an unacknowledged turn', async () => {
    const { rpc, sent } = harness()
    await expect(rpc.request('turn/start', {}, 5)).rejects.toBeInstanceOf(RpcDisconnected)
    expect(sent.filter((message) => message.method === 'turn/start')).toHaveLength(1)
    expect(rpc.isOpen).toBe(false)
  })
})
