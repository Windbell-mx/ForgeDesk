import type { AgentKind } from '../shared/diagnostics'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type Database from 'better-sqlite3'
import type { ChatExecution, ChatSession, SessionStatus, TokenUsage, TimelineItem, TurnStats } from '../shared/chat'

export interface IndexedSession extends ChatSession { threadId: string }

export class SessionStore {
  private sessions?: ChatSession[]
  private readonly cache = new Map<string, { latest?: ChatExecution | null; usage?: TokenUsage; turns?: TurnStats[] }>()

  private cached(sessionId: string) {
    if (!this.cache.has(sessionId)) {
      this.cache.clear()
      this.cache.set(sessionId, {})
    }
    return this.cache.get(sessionId)!
  }

  private invalidate() {
    this.sessions = undefined
    this.cache.clear()
  }

  constructor(private readonly db: Database.Database, private readonly kind: AgentKind) {
    db.transaction(() => {
      const stale = "status IN ('starting', 'running', 'waiting_approval')"
      db.prepare(`UPDATE executions SET status = 'unknown', ended_at = ? WHERE ${stale}
        AND session_id IN (SELECT id FROM sessions WHERE agent_type = ?)`).run(Date.now(), kind)
      db.prepare(`UPDATE sessions SET status = 'unknown' WHERE agent_type = ? AND ${stale}`).run(kind)
    }).immediate()
  }

  list(): ChatSession[] {
    return this.sessions ??= this.db.prepare(`SELECT id, title, cwd, status FROM sessions WHERE agent_type = ?
      ORDER BY updated_at DESC, id LIMIT 200`).all(this.kind) as ChatSession[]
  }

  rename(id: string, title: string) {
    this.invalidate()
    const result = this.db.prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND agent_type = ?`)
      .run(title, Date.now(), id, this.kind)
    if (result.changes !== 1) throw new Error('未找到该会话。')
  }

  delete(id: string) {
    this.invalidate()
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
    this.invalidate()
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
    this.invalidate()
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
    this.invalidate()
    const result = this.db.prepare(`UPDATE sessions SET native_session_id = ?
      WHERE id = ? AND agent_type = ? AND native_session_id IS NULL`).run(nativeId, id, this.kind)
    if (result.changes !== 1) throw new Error('无法关联原生会话。')
  }

  hasExecutions(sessionId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM executions WHERE session_id = ? LIMIT 1').get(sessionId)
  }

  latestExecution(sessionId: string): ChatExecution | null {
    const cache = this.cached(sessionId)
    if (cache.latest !== undefined) return cache.latest
    return cache.latest = (this.db.prepare(`SELECT id, status, started_at AS startedAt, ended_at AS endedAt
      FROM executions WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      .get(sessionId) as ChatExecution | undefined) ?? null
  }

  recordTokens(id: string, total: number) {
    if (!Number.isSafeInteger(total) || total < 0) return
    this.cache.clear()
    this.db.prepare('UPDATE executions SET tokens = ? WHERE id = ?').run(total, id)
  }

  turns(sessionId: string, items: Iterable<TimelineItem>): TurnStats[] {
    const rows = this.cached(sessionId).turns ??= this.db.prepare(`SELECT id, native_turn_id AS turnId, started_at AS startedAt,
      ended_at AS endedAt, status, tokens FROM executions WHERE session_id = ?
      ORDER BY started_at DESC, rowid DESC LIMIT 200`).all(sessionId) as TurnStats[]
    if (this.kind === 'codex') {
      const ids = new Set(Array.from(items, item => item.turnId))
      return rows.filter(row => ids.has(row.turnId))
    }
    // Claude history renumbers turns on reload. Match only unique execution intervals.
    const result: TurnStats[] = []
    for (const item of items) {
      if (item.kind !== 'user') continue
      const candidates = rows.filter(row => item.executionId ? item.executionId === row.id
        : item.timestamp !== undefined && row.endedAt !== null && row.status !== 'unknown' &&
          item.timestamp >= row.startedAt && item.timestamp <= row.endedAt)
      if (candidates.length === 1) result.push({ ...candidates[0]!, turnId: item.turnId })
    }
    return result
  }

  tokenUsage(sessionId: string): TokenUsage {
    const cache = this.cached(sessionId)
    if (cache.usage) return cache.usage
    const row = this.db.prepare('SELECT input_tokens AS input, output_tokens AS output, total_tokens AS total FROM sessions WHERE id = ? AND agent_type = ?')
      .get(sessionId, this.kind) as TokenUsage | undefined
    return cache.usage = row ?? { input: 0, output: 0, total: 0 }
  }

  setTokenUsage(sessionId: string, input: number, output: number, total = input + output) {
    this.invalidate()
    if (![input, output, total].every(value => Number.isSafeInteger(value) && value >= 0)) return
    this.db.prepare('UPDATE sessions SET input_tokens = ?, output_tokens = ?, total_tokens = ?, updated_at = ? WHERE id = ? AND agent_type = ?')
      .run(input, output, total, Date.now(), sessionId, this.kind)
  }

  addTokenUsage(sessionId: string, input: number, output: number) {
    this.invalidate()
    if (![input, output].every(value => Number.isSafeInteger(value) && value >= 0)) return
    this.db.prepare(`UPDATE sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
      total_tokens = total_tokens + ?, updated_at = ? WHERE id = ? AND agent_type = ?`)
      .run(input, output, input + output, Date.now(), sessionId, this.kind)
  }

  rebindEmpty(session: IndexedSession, threadId: string): IndexedSession {
    this.invalidate()
    const result = this.db.prepare(`UPDATE sessions SET native_session_id = ?, updated_at = ?
      WHERE id = ? AND native_session_id = ? AND NOT EXISTS (SELECT 1 FROM executions WHERE session_id = ?)`)
      .run(threadId, Date.now(), session.id, session.threadId, session.id)
    if (result.changes !== 1) throw new Error('无法恢复空会话。')
    return { ...session, threadId }
  }

  recordReplyTime(executionId: string, itemId: string, timestamp: number) {
    this.db.prepare('INSERT OR IGNORE INTO reply_times (execution_id, item_id, received_at) VALUES (?, ?, ?)')
      .run(executionId, itemId, timestamp)
  }

  turnTimes(sessionId: string, turnIds: string[]) {
    const times = new Map<string, { startedAt: number; endedAt: number | null; replies: Map<string, number> }>()
    if (!turnIds.length) return times
    const rows = this.db.prepare(`SELECT e.native_turn_id AS turnId, e.started_at AS startedAt,
      CASE WHEN e.status != 'unknown' THEN e.ended_at END AS endedAt, r.item_id AS itemId, r.received_at AS receivedAt
      FROM executions e LEFT JOIN reply_times r ON r.execution_id = e.id
      WHERE e.session_id = ? AND e.native_turn_id IN (${turnIds.map(() => '?').join(',')})`)
      .all(sessionId, ...turnIds) as { turnId: string; startedAt: number; endedAt: number | null; itemId: string | null; receivedAt: number | null }[]
    for (const { turnId, startedAt, endedAt, itemId, receivedAt } of rows) {
      const turn = times.get(turnId) ?? { startedAt, endedAt, replies: new Map<string, number>() }
      if (itemId && receivedAt !== null) turn.replies.set(itemId, receivedAt)
      times.set(turnId, turn)
    }
    return times
  }

  begin(sessionId: string, now = Date.now()): string {
    this.invalidate()
    const id = randomUUID()
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO executions (id, session_id, status, started_at) VALUES (?, ?, 'starting', ?)`).run(id, sessionId, now)
      this.db.prepare(`UPDATE sessions SET status = 'starting', updated_at = ? WHERE id = ?`).run(now, sessionId)
    }).immediate()
    return id
  }

  setStatus(sessionId: string, executionId: string, status: SessionStatus, nativeTurnId: string | null, ended: boolean) {
    this.invalidate()
    this.db.transaction(() => {
      const now = Date.now()
      this.db.prepare(`UPDATE executions SET status = ?, native_turn_id = ?, ended_at = ? WHERE id = ? AND session_id = ?`)
        .run(status, nativeTurnId, ended ? now : null, executionId, sessionId)
      this.db.prepare(`UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?`).run(status, now, sessionId)
    }).immediate()
  }
}
