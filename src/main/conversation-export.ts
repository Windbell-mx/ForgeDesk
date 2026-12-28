import type { ChatSnapshot } from '../shared/chat'

export function exportMarkdown(view: Pick<ChatSnapshot, 'items' | 'limitedHistory'>, title: string, agent: string) {
  const lines = ['# ' + title.replace(/[\r\n]/g, ' '), '']
  if (view.limitedHistory) lines.push('> 仅导出已加载的最近记录。', '')
  for (const item of view.items) {
    const speaker = item.kind === 'agent' ? agent : item.kind === 'user' ? '你' : item.title || '工具'
    const time = item.timestamp ? ' · ' + new Date(item.timestamp).toISOString() : ''
    lines.push('## ' + speaker + time, '')
    if (item.kind === 'agent') lines.push(item.text)
    else {
      const text = [item.command?.line, item.text].filter(Boolean).join('\n')
      const fence = '~'.repeat(Math.max(3, ...(text.match(/~+/g) ?? []).map(run => run.length + 1)))
      lines.push(fence, text, fence)
    }
    lines.push('')
  }
  return lines.join('\n')
}
