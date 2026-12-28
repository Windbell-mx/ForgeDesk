import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { type ReactNode, type RefObject } from 'react'
import { itemKey } from '../shared/chat-update'
import type { TimelineItem } from '../shared/chat'

export function visibleMessages(range: Range, match?: number) {
  const indexes = defaultRangeExtractor(range)
  if (match !== undefined && match >= 0 && match < range.count && !indexes.includes(match)) indexes.push(match)
  return indexes.sort((a, b) => a - b)
}

export function MessageList({ items, timeline, match, children }: {
  items: TimelineItem[]
  timeline: RefObject<HTMLDivElement | null>
  match?: number
  children: (item: TimelineItem, index: number) => ReactNode
}) {
  const virtual = items.length > 35
  const list = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    enabled: virtual,
    count: items.length,
    getScrollElement: () => timeline.current,
    getItemKey: index => itemKey(items[index]!),
    estimateSize: index => Math.min(900, 85 + items[index]!.text.length / 3),
    overscan: 6,
    rangeExtractor: range => visibleMessages(range, match),
  })
  const cls = (index: number) => index === match ? 'chat-row search-match' : 'chat-row'
  if (!virtual) return <>{items.map((item, index) => <div key={itemKey(item)} className={cls(index)}>{children(item, index)}</div>)}</>
  return <div className="virtual-messages" style={{ height: list.getTotalSize(), position: 'relative' }}>
    {list.getVirtualItems().map(row => <div key={row.key} ref={list.measureElement} data-index={row.index}
      style={{ position: 'absolute', top: 0, width: '100%', transform: 'translateY(' + row.start + 'px)', paddingBottom: 24 }}>
      <div className={cls(row.index)}>{children(items[row.index]!, row.index)}</div>
    </div>)}
  </div>
}
