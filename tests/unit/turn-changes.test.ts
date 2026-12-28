import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { beforeEach, afterEach, it, expect } from 'vitest'
import { TurnChanges } from '../../src/main/turn-changes'

let cwd: string
let changes: TurnChanges
const write = (path: string, text: string) => writeFile(join(cwd, path), text)
const read = (path: string) => readFile(join(cwd, path), 'utf8')
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'forge-changes-')))
  changes = new TurnChanges(() => {})
  await write('existing.txt', 'my uncommitted edit\r\n')
  await write('keep.txt', 'mine')
  await changes.begin(cwd)
  await write('existing.txt', 'assistant')
  await write('new.txt', 'new')
  changes.report(cwd, 'existing.txt', { old: 'my uncommitted edit\n', replacement: 'assistant', all: false })
  changes.report(cwd, join(cwd, 'new.txt'), { content: 'new' })
  await changes.finish(cwd, 'session', 'turn')
})
afterEach(() => rm(cwd, { recursive: true, force: true }))

it('summarizes the turn and isolates diffs by session and path', () => {
  expect(changes.summary('turn')?.files.map(f => f.path).sort()).toEqual(['existing.txt', 'new.txt'])
  const diff = changes.diff('session', 'turn', 'existing.txt')
  expect(diff).toEqual({ before: 'my uncommitted edit\r\n', after: 'assistant' })
  expect(changes.diff('session', 'turn', 'new.txt')).toEqual({ before: null, after: 'new' })
  expect(() => changes.diff('other', 'turn', 'existing.txt')).toThrow()
  expect(() => changes.diff('session', 'turn', '../file')).toThrow()
})

it('undoes only one file, preserving original CRLF and unstaged edits', async () => {
  await changes.undo('session', 'turn', 'existing.txt')
  expect(await read('existing.txt')).toBe('my uncommitted edit\r\n')
  expect(await read('new.txt')).toBe('new')
  await expect(changes.undo('session', 'turn', 'existing.txt')).rejects.toThrow()
})
it('refuses changed, unconfirmed, absent or out-of-scope targets', async () => {
  await write('existing.txt', 'later')
  await expect(changes.undo('session', 'turn', 'existing.txt')).rejects.toThrow('再次修改')
  await expect(changes.undo('session', 'turn', '../file')).rejects.toThrow()
  await changes.begin(cwd)
  await write('other.txt', 'unrelated')
  await changes.finish(cwd, 'session', 'other')
  await expect(changes.undo('session', 'other', 'other.txt')).rejects.toThrow('来源未确认')
  expect(await read('existing.txt')).toBe('later')
})

it('checks the entire set before changing anything, and restores created and deleted files', async () => {
  await write('new.txt', 'changed outside')
  await expect(changes.undo('session', 'turn', null)).rejects.toThrow('再次修改')
  expect(await read('existing.txt')).toBe('assistant')
  await write('new.txt', 'new')
  await changes.undo('session', 'turn', null)
  expect(await read('existing.txt')).toBe('my uncommitted edit\r\n')
  await expect(read('new.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  await changes.begin(cwd)
  await rm(join(cwd, 'existing.txt'))
  changes.report(cwd, 'existing.txt', { diff: 'my uncommitted edit\n' })
  await write('keep.txt', 'external edit')
  await changes.finish(cwd, 'session', 'delete')
  await changes.undo('session', 'delete', null)
  expect(await read('existing.txt')).toBe('my uncommitted edit\r\n')
  expect(await read('keep.txt')).toBe('external edit')
})

it('does not undo an unrelated edit in the same file during execution', async () => {
  await changes.begin(cwd)
  await write('existing.txt', 'assistant + unrelated edits')
  changes.report(cwd, 'existing.txt', { diff: '-assistant\n+agent' })
  await changes.finish(cwd, 'session', 'mixed')
  expect(changes.summary('mixed')?.files[0]?.confirmed).toBe(false)
  await expect(changes.undo('session', 'mixed', 'existing.txt')).rejects.toThrow('未确认')
  expect(await read('existing.txt')).toBe('assistant + unrelated edits')
})
