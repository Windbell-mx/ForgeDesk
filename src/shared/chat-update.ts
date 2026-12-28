import type { ChatSnapshot, TimelineItem } from './chat'

export const itemKey = (item: TimelineItem) => JSON.stringify([item.turnId, item.kind === 'diff' ? null : item.id])
export type ChatUpdate = Omit<ChatSnapshot, 'items'> & {
  base: number | null
  items: (TimelineItem | number)[]
}

// Claude mutates items in place, so keep detached item snapshots for comparison.
export function captureSnapshot(snapshot: ChatSnapshot): ChatSnapshot {
  return { ...snapshot, items: snapshot.items.map(item => ({ ...item, command: item.command && { ...item.command } })) }
}

function same(a: TimelineItem, b: TimelineItem) {
  return a.kind === b.kind && a.text === b.text && a.title === b.title && a.status === b.status &&
    a.timestamp === b.timestamp && a.turnEndFallback === b.turnEndFallback && a.executionId === b.executionId &&
    a.command?.line === b.command?.line && a.command?.cwd === b.command?.cwd && a.command?.exitCode === b.command?.exitCode
}

export function makeUpdate(previous: ChatSnapshot | null, next: ChatSnapshot): ChatUpdate {
  if (!previous || previous.selectedId !== next.selectedId) return { ...next, base: null }
  const indexes = new Map(previous.items.map((item, index) => [itemKey(item), index]))
  const items = next.items.map(item => {
    const index = indexes.get(itemKey(item))
    return index !== undefined && same(previous.items[index]!, item) ? index : item
  })
  return { ...next, base: previous.revision, items }
}

export function mergeUpdate(current: ChatSnapshot | null, update: ChatUpdate): ChatSnapshot | null {
  if (current && current.revision >= update.revision) return current
  if (update.base !== null && (current?.revision !== update.base || current.selectedId !== update.selectedId)) return null
  const { base, items, ...snapshot } = update
  const resolved = items.map(item => typeof item === 'number' ? current?.items[item] : item)
  return resolved.every(item => !!item) ? { ...snapshot, items: resolved as TimelineItem[] } : null
}
