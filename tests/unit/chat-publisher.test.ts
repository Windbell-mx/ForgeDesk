import { it, expect, vi } from 'vitest'
import type { ChatSnapshot } from '../../src/shared/chat'
import { publisher } from '../../src/main/chat-publisher'

it('publishes the latest revision once per burst and never reads while idle', () => {
  vi.useFakeTimers()
  try {
    let revision = 0
    const read = vi.fn(() => ({ revision, items: [] } as unknown as ChatSnapshot))
    const send = vi.fn()
    const changed = publisher(read, send)
    for (; revision < 50; revision++) changed()
    vi.advanceTimersByTime(10000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[0].revision).toBe(50)
  } finally { vi.useRealTimers() }
})

import { makeUpdate, mergeUpdate, captureSnapshot } from '../../src/shared/chat-update'
it('sends only changed rows, even for in-place mutations, and detects missed updates', () => {
  const a = { id: 'a', turnId: 'turn', title: '', text: 'question', kind: 'user' }
  const b = { ...a, id: 'b', kind: 'agent', text: 'start' }
  const state = { items: [a, b], selectedId: 's', revision: 1 } as ChatSnapshot
  const previous = captureSnapshot(state)
  b.text = 'updated'
  const patch = makeUpdate(previous, { ...state, revision: 2 })
  expect(patch.items).toEqual([0, b])
  const next = mergeUpdate(previous, patch)!
  expect(next.items[0]).toBe(previous.items[0])
  expect(next.items[1]?.text).toBe('updated')
  expect(mergeUpdate(null, patch)).toBeNull()
  expect(makeUpdate(previous, { ...state, selectedId: 'other' }).base).toBeNull()
})
