import type { ChatSnapshot } from '../shared/chat'

import { captureSnapshot, makeUpdate, type ChatUpdate } from '../shared/chat-update'

// Coalesce bursts of native deltas and never poll an idle agent.
export function publisher(read: () => ChatSnapshot | null, send: (state: ChatUpdate) => void) {
  let previous: ChatSnapshot | null = null
  let pending: ReturnType<typeof setTimeout> | undefined
  return () => {
    if (pending) return
    pending = setTimeout(() => {
      pending = undefined
      const snapshot = read()
      if (snapshot) {
        send(makeUpdate(previous, snapshot))
        previous = captureSnapshot(snapshot)
      }
    }, 40)
  }
}
