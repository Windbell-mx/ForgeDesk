import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { ClaudeMessages, isSessionId } from './claude-stream'
import { dict, string } from './codex-rpc'

// Best-effort display only. Never open arbitrary paths from the renderer or edit CLI transcripts.
// The CLI, not this preview, is the source of context for --resume.
export async function readClaudeHistory(cwd: string, sessionId: string, config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')) {
  const messages = new ClaudeMessages()
  if (!isSessionId(sessionId) || !isAbsolute(config)) return messages
  const root = await realpath(join(config, 'projects'))
  const filename = join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)
  if (await realpath(filename) !== filename) return messages
  const file = await open(filename, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile()) return messages
    const size = Math.min(stat.size, 8 * 1024 * 1024)
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await file.read(buffer, 0, size, stat.size - size)
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    if (size < stat.size) { messages.limited = true; lines.shift() }
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const frame = dict(JSON.parse(line))
        if (frame.sessionId !== sessionId || frame.isSidechain || normalize(string(frame.cwd)).toLowerCase() !== normalize(cwd).toLowerCase()) continue
        if (frame.type === 'user' || frame.type === 'assistant') messages.accept(frame, true)
      } catch { messages.limited = true }
    }
    return messages
  } finally { await file.close() }
}
