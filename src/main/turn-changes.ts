import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, realpath, unlink, writeFile, rename, link } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { applyPatch } from 'diff'
import type { FileChangeSummary } from '../shared/chat'
import type { FileComparison } from '../shared/workspace'

const ignored = new Set(['.git', '.svn', 'node_modules', '.venv', 'dist', 'release', 'build', 'out', 'target', 'coverage', '.next'])
const maxBytes = 2 * 1024 * 1024
type Entry = { bytes: Buffer; mode: number }
type Image = Map<string, Entry | null>
type Delta = { before?: Entry; after?: Entry; confirmed: boolean; restored?: boolean }
type Batch = { root: string; session: string; files: Map<string, Delta>; limited: boolean; bytes: number }
export type ReportedEdit = { diff: string } | { content: string } | { old: string; replacement: string; all: boolean }

// A tool naming a path does not prove that every change on disk belongs to that tool.
function matchesEdits(before: Entry | undefined, after: Entry | undefined, edits?: ReportedEdit[]) {
  if (!edits?.length) return false
  const normalize = (value: string) => value.replace(/\r\n/g, '\n')
  let text = normalize(before?.bytes.toString() ?? '')
  const final = normalize(after?.bytes.toString() ?? '')
  for (const edit of edits) {
    if ('content' in edit) text = normalize(edit.content)
    else if ('old' in edit) {
      const old = normalize(edit.old)
      if (!old || !text.includes(old) || (!edit.all && text.indexOf(old) !== text.lastIndexOf(old))) return false
      const replacement = normalize(edit.replacement)
      if (edit.all && text.split(old).length * replacement.length > maxBytes * 2) return false
      text = edit.all ? text.replaceAll(old, () => replacement) : text.replace(old, () => replacement)
    } else {
      const diff = normalize(edit.diff)
      if (!diff) return false
      if (!before && edits.length === 1 && diff === final) return true
      if (!after && edits.length === 1 && diff === text) return true
      if (!/^@@ /m.test(diff)) {
        const lines = diff.split('\n')
        if (!lines.every(line => /^[+-]/.test(line))) return false
        if (lines.filter(line => line.startsWith('-')).map(line => line.slice(1)).join('\n') !== text) return false
        text = lines.filter(line => line.startsWith('+')).map(line => line.slice(1)).join('\n')
      } else {
        try {
          const patched = applyPatch(text, diff)
          if (patched === false) return false
          text = patched
        } catch { return false }
      }
    }
    if (text.length > maxBytes) return false
  }
  return text === final
}

async function readEntry(path: string): Promise<Entry | null> {
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || await realpath(path) !== path) return null
  const bytes = await readFile(path)
  if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) return null
  return { bytes, mode: info.mode }
}

async function capture(root: string) {
  const files: Image = new Map()
  const dirs = [root]
  let limited = false
  let size = 0
  let count = 0
  while (dirs.length) {
    const dir = dirs.shift()!
    if (await realpath(dir) !== dir) { limited = true; continue }
    const entries = await readdir(dir, { withFileTypes: true })
    for (let i = 0; i < entries.length; i += 24) {
      const chunk = entries.slice(i, i + 24)
      count += chunk.length
      if (count > 4000 || size > 24 * 1024 * 1024) return { files, limited: true }
      await Promise.all(chunk.map(async entry => {
        const path = join(dir, entry.name)
        const key = relative(root, path).split(sep).join('/')
        if (entry.isDirectory()) {
          if (!ignored.has(entry.name)) dirs.push(path)
          return
        }
        const data = entry.isFile() ? await readEntry(path).catch(() => null) : null
        if (data) size += data.bytes.length
        files.set(key, data)
      }))
    }
  }
  return { files, limited }
}

// Retain only changed UTF-8 files in memory. Never send full project snapshots to the renderer.
export class TurnChanges {
  private readonly batches = new Map<string, Batch>()
  private baseline?: Awaited<ReturnType<typeof capture>>
  private reported = new Map<string, ReportedEdit[]>()
  busy = false
  constructor(private changed: () => void) {}

  async begin(root: string) {
    this.reported.clear()
    this.baseline = await capture(root).catch(() => undefined)
  }

  report(root: string, path: string, edit: ReportedEdit) {
    if (!path) return
    const key = resolve(root, path)
    const edits = this.reported.get(key) ?? []
    edits.push(edit)
    this.reported.set(key, edits)
  }

  forget(session: string) {
    for (const [id, batch] of this.batches) if (batch.session === session) this.batches.delete(id)
  }

  async finish(root: string, session: string, id: string) {
    const start = this.baseline
    this.baseline = undefined
    this.busy = true
    try {
      const end = await capture(root)
      if (!start) throw new Error('Missing baseline')
      const limited = start.limited || end.limited
      const files = new Map<string, Delta>()
      let bytes = 0
      for (const path of new Set([...start.files.keys(), ...end.files.keys()])) {
        const before = start.files.get(path)
        const after = end.files.get(path)
        if (before === null || after === null || (limited && (!before || !after))) continue
        if (before && after && before.bytes.equals(after.bytes)) continue
        const confirmed = matchesEdits(before, after, this.reported.get(resolve(root, path)))
        files.set(path, { before, after, confirmed })
        bytes += (before?.bytes.length ?? 0) + (after?.bytes.length ?? 0)
      }
      this.batches.set(id, { session, root, files, limited, bytes })
      let total = Array.from(this.batches.values()).reduce((sum, batch) => sum + batch.bytes, 0)
      while (this.batches.size > 20 || total > 64 * 1024 * 1024) {
        const first = this.batches.keys().next().value!
        total -= this.batches.get(first)!.bytes
        this.batches.delete(first)
      }
    } catch {
      this.batches.set(id, { session, root, files: new Map(), limited: true, bytes: 0 })
    } finally { this.reported.clear(); this.busy = false; this.changed() }
  }

  summary(id: string): FileChangeSummary | undefined {
    const batch = this.batches.get(id)
    if (!batch) return
    return { limited: batch.limited, files: Array.from(batch.files, ([path, change]) => ({
      path, status: !change.before ? '新增' : !change.after ? '删除' : '修改',
      confirmed: change.confirmed, restored: !!change.restored,
    })) }
  }

  private batch(session: string, id: string) {
    const batch = this.batches.get(id)
    if (!batch || batch.session !== session) throw new Error('本轮快照已不可用。')
    return batch
  }

  private async verify(batch: Batch, path: string, change: Delta) {
    if (!change.confirmed || change.restored) throw new Error('变更来源未确认或已撤销。')
    const target = join(batch.root, path)
    if (await realpath(dirname(target)) !== dirname(target)) throw new Error('文件目录已改变。')
    const current = await readEntry(target).catch(error => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (current === null || current?.mode !== change.after?.mode ||
        (current && !current.bytes.equals(change.after!.bytes))) {
      throw new Error('文件已再次修改，已停止撤销：' + path)
    }
    return target
  }

  async undo(session: string, id: string, path: string | null) {
    if (this.busy) throw new Error('正在处理工作区变更。')
    const batch = this.batch(session, id)
    if (path === null && batch.limited) throw new Error('快照不完整，不可整轮回退。')
    const selected = [...batch.files].filter(([name, change]) =>
      path === null ? change.confirmed && !change.restored : name === path)
    if (!selected.length) throw new Error('没有可撤销的文件。')
    this.busy = true
    this.changed()
    const staged: { target: string; backup?: string; change: Delta; written: boolean }[] = []
    try {
      for (const [name, change] of selected) await this.verify(batch, name, change)
      try {
        for (const [name, change] of selected) {
          const target = await this.verify(batch, name, change)
          const backup = change.after ? target + '.forge-' + randomUUID() : undefined
          if (backup) await rename(target, backup)
          staged.push({ target, backup, change, written: false })
          if (backup && !(await readEntry(backup))?.bytes.equals(change.after!.bytes)) throw new Error('文件已再次改变。')
        }
        for (const step of staged) {
          const { target, change } = step
          if (!change.before) continue
          if (await realpath(dirname(target)) !== dirname(target)) throw new Error('工作目录已改变。')
          await writeFile(target, change.before.bytes, { flag: 'wx', mode: change.before.mode })
          step.written = true
        }
      } catch (error) {
        const failed: string[] = []
        for (const step of staged.reverse()) {
          try {
            if (step.written) {
              await this.verify(batch, relative(batch.root, step.target), { ...step.change, after: step.change.before })
              await unlink(step.target)
            }
            if (step.backup) { await link(step.backup, step.target); await unlink(step.backup) }
          } catch { failed.push(step.backup ?? step.target) }
        }
        if (failed.length) throw new Error('部分文件无法复原，请检查备份及路径：' + failed.join('、'))
        throw error
      }
      for (const step of staged) step.change.restored = true
      const cleanup = await Promise.allSettled(staged.map(step => step.backup && unlink(step.backup)))
      if (cleanup.some(result => result.status === 'rejected')) throw new Error('已回退，部分 .forge- 备份未能清理。')
      return selected.map(([name]) => name)
    } finally { this.busy = false; this.changed() }
  }

  diff(session: string, id: string, path: string): FileComparison {
    const file = this.batch(session, id).files.get(path)
    if (!file) throw new Error('文件不在本轮记录中。')
    return { before: file.before?.bytes.toString() ?? null, after: file.after?.bytes.toString() ?? null }
  }
}
