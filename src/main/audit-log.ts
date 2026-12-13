import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'

export type AuditCategory = 'session' | 'request' | 'command'
export interface AuditEvent {
  id: string
  time: string
  category: AuditCategory
  agent?: 'codex' | 'claude'
  action: string
  sessionId?: string
  sessionTitle?: string
  executionId?: string
  details?: Record<string, string | number | boolean | null | undefined>
}

let filePath = ''
const retentionMs = 7 * 24 * 60 * 60 * 1000
const chunkSize = 64 * 1024

export function configureAuditLog(path: string) {
  filePath = path
  mkdirSync(dirname(path), { recursive: true })
  pruneAuditLog()
}

export function auditEvent(event: Omit<AuditEvent, 'id' | 'time'>) {
  if (!filePath) return
  const record: AuditEvent = { ...event, id: randomUUID(), time: new Date().toISOString() }
  try { appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8') } catch { /* Logging must never interrupt a chat task. */ }
}

export function pruneAuditLog(): number {
  if (!filePath || !existsSync(filePath)) return 0
  const temporaryPath = `${filePath}.tmp`
  const cutoff = Date.now() - retentionMs
  let removed = 0
  let input = -1
  let output = -1
  try {
    input = openSync(filePath, 'r')
    output = openSync(temporaryPath, 'w')
    const chunk = Buffer.allocUnsafe(chunkSize)
    let pending = ''
    const decoder = new StringDecoder('utf8')
    const writeRecord = (line: string) => {
      if (!line) return
      try {
        const record = JSON.parse(line) as { time?: unknown }
        const timestamp = typeof record.time === 'string' ? Date.parse(record.time) : NaN
        if (Number.isFinite(timestamp) && timestamp >= cutoff) writeSync(output, `${line}\n`)
        else removed++
      } catch { removed++ }
    }
    let bytesRead: number
    while ((bytesRead = readSync(input, chunk, 0, chunk.length, null)) > 0) {
      pending += decoder.write(chunk.subarray(0, bytesRead))
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) writeRecord(line)
    }
    pending += decoder.end()
    writeRecord(pending)
    fsyncSync(output)
    closeSync(input); input = -1
    closeSync(output); output = -1
    renameSync(temporaryPath, filePath)
  } catch {
    if (input !== -1) closeSync(input)
    if (output !== -1) closeSync(output)
    try { unlinkSync(temporaryPath) } catch { /* No temporary file to remove. */ }
    return 0
  }
  return removed
}

export function clearAuditLog(): boolean {
  if (!filePath) return false
  try {
    const handle = openSync(filePath, 'w')
    fsyncSync(handle)
    closeSync(handle)
    return true
  } catch { /* Report failure to the settings UI. */ return false }
}




