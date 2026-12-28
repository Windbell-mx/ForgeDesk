import type { TimelineItem } from '../shared/chat'

export function regenerationPrompts(items: TimelineItem[]) {
  const questions = new Map<string, string>()
  const replies = new Map<string, TimelineItem>()
  for (const item of items) {
    if (item.kind === 'user' && !item.text.endsWith('[显示内容已截断]')) questions.set(item.turnId, item.text)
    if (item.kind === 'agent') replies.set(item.turnId, item)
  }
  const prompts = new Map<TimelineItem, string>()
  for (const [turn, reply] of replies) {
    const question = questions.get(turn)
    if (question) prompts.set(reply, question)
  }
  return prompts
}

export function searchMessages(items: TimelineItem[], query: string) {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  return items.flatMap((item, index) => {
    const source = [item.title, item.command?.line, item.text].filter(Boolean).join(' ')
    const offset = source.toLowerCase().indexOf(needle)
    return offset < 0 ? [] : [{ index, snippet: source.slice(Math.max(0, offset - 15), offset + needle.length + 30) }]
  })
}
