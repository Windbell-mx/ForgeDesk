import { expect, it } from 'vitest'
import { compareFiles } from '../../src/renderer/comparison'

it('pairs replacements and keeps unchanged lines aligned after asymmetric inserts and deletes', () => {
  const result = compareFiles({ before: 'a\nold\nb\nc\nd\ne\n', after: 'a\nnew\nmore\nb\nd\ne\n' })
  expect(result.rows.map(row => [row.left, row.right])).toEqual([
    [1, 1], [2, 2], [undefined, 3], [3, 4], [4, undefined], [5, 5], [6, 6],
  ])
  expect(result.changes).toEqual([1, 4])
  expect(result.added).toBe(2)
  expect(result.removed).toBe(2)
  expect(result.rows.map(row => row.changed)).toEqual([false, true, true, false, true, false, false])
})

it('distinguishes blank lines, absent sides and empty files without phantom trailing rows', () => {
  const added = compareFiles({ before: null, after: '\ntext\n' })
  expect(added.left.label).toBe('文件不存在')
  expect(added.right.lines).toEqual(['', 'text'])
  expect(added.rows.map(row => row.right)).toEqual([1, 2])
  expect(added.rows.every(row => row.left === undefined)).toBe(true)
  const deleted = compareFiles({ before: 'one\ntwo', after: null })
  expect(deleted.rows.map(row => row.left)).toEqual([1, 2])
  expect(deleted.rows.every(row => row.right === undefined)).toBe(true)
  expect(compareFiles({ before: '', after: null }).left.label).toBe('空文件')
})

it('keeps context and compares Windows and Unix line endings without losing final newline changes', () => {
  const context = 'unchanged\r\n'.repeat(1000)
  const result = compareFiles({ before: context + 'end', after: context.replaceAll('\r', '') + 'end\n' })
  expect(result.rows).toHaveLength(1001)
  expect(result.changes).toEqual([1000])
  expect(result.left.noNewline).toBe(true)
  expect(result.right.noNewline).toBe(false)
  expect(result.left.label).toContain('CRLF')
  expect(result.right.label).toContain('LF')
})

it('checks the combined line limit before allocating rows, including unterminated lines', () => {
  expect(() => compareFiles({ before: '\n'.repeat(100_000), after: '\n'.repeat(100_000) + 'end' })).toThrow('20 万行')
})
