import type { AgentKind } from '../shared/diagnostics'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type Database from 'better-sqlite3'
import type { ChatExecution, ChatSession, SessionStatus, TokenUsage } from '../shared/chat'

export interface IndexedSession extends ChatSession { threadId: string }

export class SessionStore {
  constructor(private readonly db: Database.Database, private readonly kind: AgentKind) {
    db.transaction(() => {
      const stale = "status IN ('starting', 'running', 'waiting_approval')"
      db.prepare(`UPDATE executions SET status = 'unknown', ended_at = ? WHERE ${stale}
        AND session_id IN (SELECT id FROM sessions WHERE agent_type = ?)`).run(Date.now(), kind)
      db.prepare(`UPDATE sessions SET status = 'unknown' WHERE agent_type = ? AND ${stale}`).run(kind)
    }).immediate()
  }

  list(): ChatSession[] {
    return this.db.prepare(`SELECT id, title, cwd, status FROM sessions WHERE agent_type = ?
      ORDER BY updated_at DESC, id LIMIT 200`).all(this.kind) as ChatSession[]
  }

  rename(id: string, title: string) {
    const result = this.db.prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND agent_type = ?`)
      .run(title, Date.now(), id, this.kind)
    if (result.changes !== 1) throw new Error('未找到该会话。')
  }

  delete(id: string) {
    this.db.transaction(() => {
      const exists = this.db.prepare('SELECT 1 FROM sessions WHERE id = ? AND agent_type = ?').get(id, this.kind)
      if (!exists) throw new Error('未找到该会话。')
      this.db.prepare('DELETE FROM executions WHERE session_id = ?').run(id)
      this.db.prepare('DELETE FROM sessions WHERE id = ? AND agent_type = ?').run(id, this.kind)
    }).immediate()
  }

  get(id: string): IndexedSession | undefined {
    return this.db.prepare(`SELECT id, COALESCE(native_session_id, '') AS threadId, title, cwd, status FROM sessions
      WHERE id = ? AND agent_type = ? AND (native_session_id IS NOT NULL OR agent_type = 'claude')`).get(id, this.kind) as IndexedSession | undefined
  }

  create(cwd: string, threadId: string | null): IndexedSession {
    return this.db.transaction(() => {
      const now = Date.now()
      const projectName = basename(cwd) || cwd
      const initialTitle = '\u65b0\u4f1a\u8bdd'
      this.db.prepare(`INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET updated_at = excluded.updated_at`).run(randomUUID(), projectName, cwd, now, now)
      const id = randomUUID()
      this.db.prepare(`INSERT INTO sessions (id, project_id, agent_type, native_session_id, title, cwd, status, created_at, updated_at)
        SELECT ?, id, ?, ?, ?, path, 'idle', ?, ? FROM projects WHERE path = ?`).run(id, this.kind, threadId, initialTitle, now, now, cwd)
      return { id, cwd, threadId: threadId ?? '', title: initialTitle, status: 'idle' as const }
    }).immediate()
  }

  titleFromFirstMessage(sessionId: string, text: string): string | null {
    const initialTitle = '\u65b0\u4f1a\u8bdd'
    const title = text.trim().replace(/\s+/g, ' ').slice(0, 80)
    if (!title) return null
    const result = this.db.prepare(`UPDATE sessions SET title = ?, updated_at = ?
      WHERE id = ? AND agent_type = ?
      AND (title = ? OR title = (SELECT name FROM projects WHERE projects.id = sessions.project_id))
      AND NOT EXISTS (SELECT 1 FROM executions WHERE session_id = ?)`)
      .run(title, Date.now(), sessionId, this.kind, initialTitle, sessionId)
    return result.changes === 1 ? title : null
  }

  bindNativeId(id: string, nativeId: string) {
    const result = this.db.prepare(`UPDATE sessions SET native_session_id = ?
      WHERE id = ? AND agent_type = ? AND native_session_id IS NULL`).run(nativeId, id, this.kind)
    if (result.changes !== 1) throw new Error('无法关联原生会话。')
  }

  hasExecutions(sessionId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM executions WHERE session_id = ? LIMIT 1').get(sessionId)
  }

  latestExecution(sessionId: string): ChatExecution | null {
    return (this.db.prepare(`SELECT id, status, started_at AS startedAt, ended_at AS endedAt
      FROM executions WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      .get(sessionId) as ChatExecution | undefined) ?? null
  }

  tokenUsage(sessionId: string): TokenUsage {
    const row = this.db.prepare('SELECT input_tokens AS input, output_tokens AS output, total_tokens AS total FROM sessions WHERE id = ? AND agent_type = ?')
      .get(sessionId, this.kind) as TokenUsage | undefined
    return row ?? { input: 0, output: 0, total: 0 }
  }

  setTokenUsage(sessionId: string, input: number, output: number, total = input + output) {
    if (![input, output, total].every(value => Number.isSafeInteger(value) && value >= 0)) return
    this.db.prepare('UPDATE sessions SET input_tokens = ?, output_tokens = ?, total_tokens = ?, updated_at = ? WHERE id = ? AND agent_type = ?')
      .run(input, output, total, Date.now(), sessionId, this.kind)
  }

  addTokenUsage(sessionId: string, input: number, output: number) {
    if (![input, output].every(value => Number.isSafeInteger(value) && value >= 0)) return
    this.db.prepare(`UPDATE sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
      total_tokens = total_tokens + ?, updated_at = ? WHERE id = ? AND agent_type = ?`)
      .run(input, output, input + output, Date.now(), sessionId, this.kind)
  }

  rebindEmpty(session: IndexedSession, threadId: string): IndexedSession {
    const result = this.db.prepare(`UPDATE sessions SET native_session_id = ?, updated_at = ?
      WHERE id = ? AND native_session_id = ? AND NOT EXISTS (SELECT 1 FROM executions WHERE session_id = ?)`)
      .run(threadId, Date.now(), session.id, session.threadId, session.id)
    if (result.changes !== 1) throw new Error('无法恢复空会话。')
    return { ...session, threadId }
  }

  begin(sessionId: string): string {
    const id = randomUUID()
    this.db.transaction(() => {
      const now = Date.now()
      this.db.prepare(`INSERT INTO executions (id, session_id, status, started_at) VALUES (?, ?, 'starting', ?)`).run(id, sessionId, now)
      this.db.prepare(`UPDATE sessions SET status = 'starting', updated_at = ? WHERE id = ?`).run(now, sessionId)
    }).immediate()
    return id
  }

  setStatus(sessionId: string, executionId: string, status: SessionStatus, nativeTurnId: string | null, ended: boolean) {
    this.db.transaction(() => {
      const now = Date.now()
      this.db.prepare(`UPDATE executions SET status = ?, native_turn_id = ?, ended_at = ? WHERE id = ? AND session_id = ?`)
        .run(status, nativeTurnId, ended ? now : null, executionId, sessionId)
      this.db.prepare(`UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?`).run(status, now, sessionId)
    }).immediate()
  }
}
