import Database from 'better-sqlite3'

const executionState = `CHECK (status IN ('idle', 'starting', 'running', 'waiting_approval',
  'completed', 'failed', 'cancelled', 'interrupted', 'unknown'))`

const migrations = [
  `CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    agent_type TEXT NOT NULL CHECK (agent_type IN ('codex', 'claude')),
    native_session_id TEXT, title TEXT NOT NULL, cwd TEXT NOT NULL,
    status TEXT NOT NULL ${executionState}, archived_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_project_idx ON sessions(project_id);
  CREATE TABLE executions (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    native_turn_id TEXT, status TEXT NOT NULL ${executionState},
    pid INTEGER, process_started_at INTEGER, started_at INTEGER, ended_at INTEGER, exit_code INTEGER
  );
  CREATE INDEX executions_session_idx ON executions(session_id);
  CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);`,
  `ALTER TABLE sessions ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;`,
  `CREATE TABLE reply_times (
    execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL, received_at INTEGER NOT NULL,
    PRIMARY KEY (execution_id, item_id)
  );`,
  `ALTER TABLE executions ADD COLUMN tokens INTEGER;`,
] as const

export const SCHEMA_VERSION = migrations.length

export function openDatabase(filename: string): Database.Database {
  const database = new Database(filename)
  try {
    database.pragma('foreign_keys = ON')
    database.transaction(() => {
      const from = database.pragma('user_version', { simple: true }) as number
      if (!Number.isInteger(from) || from < 0 || from > SCHEMA_VERSION) {
        throw new Error('Unsupported ForgeDesk database schema')
      }
      for (const [index, migration] of migrations.entries()) {
        if (index < from) continue
        database.exec(migration)
        database.pragma(`user_version = ${index + 1}`)
      }
    }).immediate()
    return database
  } catch (error) {
    database.close()
    throw error
  }
}
