import { useEffect, useRef, useState } from 'react'
import type { TimelineItem } from '../shared/chat'
import { searchMessages } from './conversation'

export function useConversationSearch(items: TimelineItem[], active: boolean, sessionId?: string) {
  const [query, setQuery] = useState<string | null>(null)
  const [position, setPosition] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const results = searchMessages(items, query ?? '')
  const index = position % (results.length || 1)
  const current = results[index]
  function move(direction: number) { setPosition((index + direction + results.length) % (results.length || 1)) }
  useEffect(() => { setQuery(null); setPosition(0) }, [sessionId, active])
  useEffect(() => {
    if (!active) return
    function find(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && !document.querySelector('dialog[open]')) {
        event.preventDefault()
        setQuery(existing => existing ?? '')
        input.current?.select()
      }
      if (event.key === 'Escape') setQuery(null)
    }
    window.addEventListener('keydown', find)
    return () => window.removeEventListener('keydown', find)
  }, [active])
  const bar = query !== null && <div role="search" className="conversation-search">
    <input ref={input} autoFocus type="text" aria-label="搜索对话内容" placeholder="搜索已加载的消息" value={query}
      onChange={event => { setQuery(event.target.value); setPosition(0) }}
      onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) move(event.shiftKey ? -1 : 1) }} />
    <span aria-live="polite">{current ? index + 1 : 0}/{results.length}</span>
    <button aria-label="上一条匹配" onClick={() => move(-1)}>↑</button>
    <button aria-label="下一条匹配" onClick={() => move(1)}>↓</button>
    <button aria-label="关闭搜索" onClick={() => setQuery(null)}>×</button>
    {current && <small>{current.snippet}</small>}
  </div>
  return { bar, match: current?.index, query }
}
