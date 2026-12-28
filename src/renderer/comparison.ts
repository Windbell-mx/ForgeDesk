import { diffLines } from 'diff'
import type { FileComparison } from '../shared/workspace'

export type ComparisonRow = { left?: number; right?: number; changed: boolean }

function lineCount(text: string | null) {
  if (!text) return 0
  let count = text.endsWith('\n') ? 0 : 1
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (++count > 200_000) break
  }
  return count
}

function version(text: string | null) {
  const normalized = (text ?? '').replace(/\r\n/g, '\n')
  const lines = normalized ? normalized.split('\n') : []
  const noNewline = normalized !== '' && !normalized.endsWith('\n')
  if (lines.length && !noNewline) lines.pop()
  const ending = text?.includes('\r\n') ? (/(^|[^\r])\n/.test(text) ? '混合换行' : 'CRLF')
    : text?.includes('\n') ? 'LF' : ''
  const label = text === null ? '文件不存在' : !text ? '空文件' : [lines.length + ' 行', ending].filter(Boolean).join(' · ')
  return { normalized, lines, label, noNewline }
}

export function compareFiles({ before, after }: FileComparison) {
  if (lineCount(before) + lineCount(after) > 200_000) {
    throw new Error('两侧合计超过 20 万行，无法逐行对比。')
  }
  const left = version(before)
  const right = version(after)
  const parts = diffLines(left.normalized, right.normalized, { timeout: 250 })
  if (!parts) throw new Error('差异过大，无法在限定时间内完成逐行对比。')
  const rows: ComparisonRow[] = []
  const changes: number[] = []
  let a = 0, b = 0, added = 0, removed = 0
  for (let i = 0; i < parts.length;) {
    const part = parts[i]!
    if (!part.added && !part.removed) {
      for (let j = 0; j < part.count; j++) rows.push({ left: ++a, right: ++b, changed: false })
      i++
      continue
    }
    // A replacement can span unequal line counts. Pad only within this change block.
    let oldCount = 0, newCount = 0
    while (parts[i]?.added || parts[i]?.removed) {
      const edit = parts[i++]!
      if (edit.added) newCount += edit.count
      else oldCount += edit.count
    }
    changes.push(rows.length)
    added += newCount
    removed += oldCount
    for (let j = 0; j < Math.max(oldCount, newCount); j++) {
      rows.push({ left: j < oldCount ? ++a : undefined, right: j < newCount ? ++b : undefined, changed: true })
    }
  }
  return { left, right, rows, changes, added, removed }
}
