import { createContext, useContext } from 'react'
import type { FileComparison } from '../shared/workspace'

export function DiffView({ text }: { text: string }) {
  return <pre className="diff-view">{text.split('\n').map((line, index) =>
    <span key={index} className={/^(--- |\+\+\+ |@@)/.test(line) ? 'diff-header'
      : line.startsWith('+') ? 'diff-added' : line.startsWith('-') ? 'diff-removed' : undefined}>{line || ' '}</span>)}</pre>
}

export type DiffRequest = { path: string; turnId?: string; load: () => Promise<FileComparison> }
export const DiffContext = createContext<((request: DiffRequest) => void) | null>(null)

export function DiffButton(request: DiffRequest) {
  const open = useContext(DiffContext)
  return <button type="button" className="message-action" disabled={!open}
    title={`并排对比 ${request.path}`} onClick={() => open?.(request)}>Diff</button>
}
