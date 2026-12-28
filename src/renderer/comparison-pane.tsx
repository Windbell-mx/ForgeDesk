import { useVirtualizer } from '@tanstack/react-virtual'
import { diffWordsWithSpace } from 'diff'
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { DiffRequest } from './diff-view'
import { compareFiles, type ComparisonRow } from './comparison'
import { Icon } from './icons'
import './comparison.css'

type Comparison = ReturnType<typeof compareFiles>
type Result = { comparison: Comparison; originalPath?: string } | { error: string }

export default function ComparisonPane({ request }: { request: DiffRequest }) {
  const [result, setResult] = useState<Result>()
  useEffect(() => {
    let current = true
    setResult(undefined)
    request.load().then(files => {
      if (current) setResult({ comparison: compareFiles(files), originalPath: files.originalPath })
    }).catch(error => {
      if (current) setResult({ error: error instanceof Error ? error.message : String(error) })
    })
    return () => { current = false }
  }, [request])

  if (!result) return <p className="comparison-message" role="status">正在对比 {request.path}…</p>
  if ('error' in result) return <p className="comparison-message" role="alert">{result.error}</p>
  const path = result.originalPath ? result.originalPath + ' → ' + request.path : request.path
  return <SplitView path={path} turn={!!request.turnId} comparison={result.comparison} />
}

function SplitView({ path, turn, comparison }: { path: string; turn: boolean; comparison: Comparison }) {
  const { left, right, rows, changes, added, removed } = comparison
  const viewport = useRef<HTMLDivElement>(null)
  const [current, setCurrent] = useState(0)
  const list = useVirtualizer({
    count: rows.length, getScrollElement: () => viewport.current, estimateSize: () => 23, overscan: 12,
  })
  const selected = changes[current]
  const digits = Math.max(4, String(Math.max(left.lines.length, right.lines.length)).length)
  useLayoutEffect(() => {
    if (selected !== undefined) list.scrollToIndex(Math.max(0, selected - 3), { align: 'start' })
  }, [list, selected])

  return <section className="comparison" aria-label={`文件对比 ${path}`}>
    <header className="comparison-toolbar">
      <strong title={path}>{path}</strong>
      <span className="comparison-counts"><b>+{added}</b><b>−{removed}</b></span>
      {changes.length > 0 ? <div className="comparison-nav">
        <button aria-label="上一处更改" title="上一处更改" disabled={changes.length < 2}
          onClick={() => setCurrent((current + changes.length - 1) % changes.length)}><Icon name="arrowUp" size={16} /></button>
        <span aria-live="polite">{current + 1} / {changes.length}</span>
        <button aria-label="下一处更改" title="下一处更改" disabled={changes.length < 2}
          onClick={() => setCurrent((current + 1) % changes.length)}><Icon name="arrowDown" size={16} /></button>
      </div> : <span>无行内容差异</span>}
    </header>
    <div className="comparison-head">
      <div><strong>原版 · {turn ? '本轮开始前' : 'HEAD'}</strong><span>{left.label}</span></div>
      <div><strong>修改后 · {turn ? '本轮结束后' : '工作区'}</strong><span>{right.label}</span></div>
    </div>
    <div className="comparison-scroll" ref={viewport} tabIndex={0} aria-label="逐行对比">
      {!rows.length && <p className="comparison-message">没有可对比的文本行。</p>}
      <div style={{ height: list.getTotalSize(), position: 'relative', '--number-width': (digits + 1.5) + 'ch' } as CSSProperties}>
        {list.getVirtualItems().map(item => <div key={item.key} data-index={item.index} ref={list.measureElement}
          className={'comparison-row' + (item.index === selected ? ' is-current' : '')}
          style={{ transform: 'translateY(' + item.start + 'px)' }}>
          <LinePair row={rows[item.index]!} comparison={comparison} />
        </div>)}
      </div>
    </div>
  </section>
}

const LinePair = memo(function LinePair({ row, comparison }: { row: ComparisonRow; comparison: Comparison }) {
  const left = row.left ? comparison.left.lines[row.left - 1] : undefined
  const right = row.right ? comparison.right.lines[row.right - 1] : undefined
  const parts = row.changed && left && right && left !== right && left.length + right.length < 2000
    ? diffWordsWithSpace(left, right, { maxEditLength: 80 }) : undefined
  function cell(side: 'left' | 'right', text: string | undefined) {
    const number = row[side]
    const original = side === 'left'
    if (number === undefined) return <div className="comparison-gap" aria-hidden="true" />
    const version = comparison[side]
    const noNewline = version.noNewline && number === version.lines.length
    let content: ReactNode = text
    if (parts) content = parts.map((part, i) => {
      if (original ? part.added : part.removed) return null
      return part.added || part.removed ? <mark key={i}>{part.value}</mark> : part.value
    })
    return <div className={'comparison-line' + (row.changed ? original ? ' diff-removed' : ' diff-added' : '')}>
      <span className="comparison-number">{number}</span>
      <span className="comparison-sign" aria-hidden="true">{row.changed && (original ? '−' : '+')}</span>
      <code>{content}{noNewline && <small title="文件末尾没有换行符">无末尾换行</small>}</code>
    </div>
  }
  return <>{cell('left', left)}{cell('right', right)}</>
})
