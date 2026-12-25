import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import type { IPty } from 'node-pty'
import type { ShellEvent } from '../shared/workspace'

const requireNative = createRequire(import.meta.url)
const maxPending = 512 * 1024
const validSize = (cols: number, rows: number) => Number.isInteger(cols) && cols >= 2 && cols <= 1000 &&
  Number.isInteger(rows) && rows >= 1 && rows <= 500

// One registry per assistant in the sole trusted window. Inactive workspaces
// keep receiving output, but only the selected workspace can send keystrokes.
export class WorkspaceShells {
  private readonly sessions = new Map<string, { cwd: string; pty: IPty; pending: number }>()

  start(id: string, cwd: string, cols: number, rows: number, emit: (event: ShellEvent) => void) {
    if (process.platform !== 'win32' || !isAbsolute(cwd) || !validSize(cols, rows) || this.sessions.has(id)) {
      throw new Error('Invalid terminal request')
    }
    if (this.sessions.size >= 16) throw new Error('最多同时运行 16 个终端，请先关闭不用的终端。')
    const { spawn } = requireNative('node-pty') as typeof import('node-pty')
    const shell = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const pty = spawn(shell, ['-NoLogo', '-NoProfile'], { cwd, cols, rows, env: process.env })
    const session = { cwd, pty, pending: 0 }
    this.sessions.set(id, session)
    pty.onData(data => {
      if (this.sessions.get(id) !== session) return
      session.pending += data.length
      if (session.pending >= maxPending) pty.pause()
      emit({ id, data })
    })
    pty.onExit(({ exitCode }) => {
      if (this.sessions.get(id) !== session) return
      this.sessions.delete(id)
      emit({ id, exitCode })
    })
  }

  acknowledge(id: string, length: number) {
    const session = this.sessions.get(id)
    if (!session || !Number.isSafeInteger(length) || length <= 0 || length > session.pending) return
    const previous = session.pending
    session.pending -= length
    if (previous >= maxPending && session.pending < maxPending) session.pty.resume()
  }

  active(id: string, cwd: string) {
    const session = this.sessions.get(id)
    if (!session || session.cwd !== cwd) throw new Error('Terminal is not in the active workspace')
    return session.pty
  }

  resize(id: string, cwd: string, cols: number, rows: number) {
    if (!validSize(cols, rows)) throw new Error('Invalid terminal size')
    this.active(id, cwd).resize(cols, rows)
  }

  close(id: string) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    try { session.pty.kill() } catch { /* Already exited. */ }
  }

  dispose() {
    for (const id of this.sessions.keys()) this.close(id)
  }
}
