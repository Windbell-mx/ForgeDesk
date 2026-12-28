import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../../src/main/database'

let directory: string
let filename: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'forgedesk-db-test-'))
  filename = join(directory, 'app.sqlite3')
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

it('creates and reopens a versioned database without losing rows', () => {
  const database = openDatabase(filename)
  try {
    expect(database.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION)
    database.prepare('INSERT INTO app_settings VALUES (?, ?, ?)').run('test', 'saved', 1)
  } finally { database.close() }
  const reopened = openDatabase(filename)
  try {
    expect(reopened.prepare('SELECT value FROM app_settings WHERE key = ?').pluck().get('test')).toBe('saved')
    expect(reopened.pragma('foreign_keys', { simple: true })).toBe(1)
  } finally { reopened.close() }
})

it('preserves a database from a newer application version', () => {
  const database = new Database(filename)
  database.pragma('user_version = 999')
  database.close()
  expect(() => openDatabase(filename)).toThrow('Unsupported ForgeDesk database schema')
  const reopened = new Database(filename)
  try { expect(reopened.pragma('user_version', { simple: true })).toBe(999) }
  finally { reopened.close() }
})

it('rolls back a failed migration instead of advancing the schema version', () => {
  const database = new Database(filename)
  database.exec('CREATE TABLE sessions (stub INTEGER)')
  database.close()
  expect(() => openDatabase(filename)).toThrow()
  const reopened = new Database(filename)
  try {
    expect(reopened.pragma('user_version', { simple: true })).toBe(0)
    expect(reopened.prepare("SELECT name FROM sqlite_master WHERE name = 'projects'").get()).toBeUndefined()
  } finally { reopened.close() }
})

import { SessionStore } from '../../src/main/session-store'
it('reuses derived session state during streaming and refreshes it on writes', () => {
  const db = openDatabase(':memory:')
  try {
    const store = new SessionStore(db, 'codex')
    const session = store.create('workspace', 'thread')
    const list = store.list()
    expect(store.list()).toBe(list)
    expect(store.latestExecution(session.id)).toBeNull()
    const execution = store.begin(session.id)
    store.setStatus(session.id, execution, 'running', 'one', false)
    expect(store.list()).not.toBe(list)
    const current = store.latestExecution(session.id)
    expect(current?.id).toBe(execution)
    expect(store.latestExecution(session.id)).toBe(current)
    expect(store.tokenUsage(session.id)).toBe(store.tokenUsage(session.id))
    store.setTokenUsage(session.id, 1, 2)
    expect(store.tokenUsage(session.id).total).toBe(3)
    store.delete(session.id)
    expect(store.list()).toHaveLength(0)
  } finally { db.close() }
})
