import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ReplyText } from '../../src/renderer/chat-message'

it('renders GFM, fenced code and tasks without active HTML or automatic network requests', () => {
  const html = renderToStaticMarkup(createElement(ReplyText, { text: [
    '# 标题', '', '|a|b|', '|---|---|', '|x|**y**|', '', '- [x] done', '', '> ~~old~~', '',
    '~~~js', 'const a = 123', '~~~', '', '<script>alert(1)</script>', '', '![alt](https://example.org/pic)', '[bad](javascript:alert(1))',
  ].join('\n') }))
  for (const match of ['<h1>', '<table>', '<strong>y', 'checkbox', '<blockquote>', '<del>', 'hljs-keyword', '复制代码']) expect(html).toContain(match)
  expect(html).not.toMatch(/<script|<img|javascript:/)
})

import { UserMessage } from '../../src/renderer/chat-message'
it('offers editing on sent messages only and keeps the original text inert', () => {
  const props = { text: '<b>original</b>' }
  expect(renderToStaticMarkup(createElement(UserMessage, props))).not.toContain('编辑并重发')
  const html = renderToStaticMarkup(createElement(UserMessage, { ...props, edit() {} }))
  expect(html).toContain('编辑并重发')
  expect(html).toContain('&lt;b&gt;original')
})

import { regenerationPrompts } from '../../src/renderer/conversation'
it('regenerates only the last reply of the same turn, never an orphan or clipped prompt', () => {
  const user = { id: '1', kind: 'user' as const, title: '', text: 'q', turnId: 't' }
  const agent = { ...user, id: '2', kind: 'agent' as const, text: 'reply' }
  const last = { ...agent, id: '3' }
  const prompts = regenerationPrompts([user, agent, last, { ...agent, turnId: 'other' }])
  expect([...prompts.entries()]).toEqual([[last, 'q']])
  expect(regenerationPrompts([{ ...user, text: '[显示内容已截断]' }, last]).size).toBe(0)
})

import { searchMessages } from '../../src/renderer/conversation'
it('finds literal text and command lines in timeline order, ignoring case', () => {
  const item = { turnId: '1', id: 'c', kind: 'command' as const, title: '', text: '', command: { line: 'Test[abc]' } }
  const items = [item, { ...item, command: undefined, text: 'test[123]' }]
  expect(searchMessages(items, 'TEST[').map(match => match.index)).toEqual([0, 1])
  expect(searchMessages(items, '  ')).toEqual([])
})

import { claudeInput, codexInput, composePrompt, validImages } from '../../src/shared/attachments'
it('passes pasted images as structured content, not base64 in displayed prompts', () => {
  const url = 'data:image/png;base64,YQ=='
  const { text, images } = composePrompt('', [{ name: 'shot.png', image: url }])
  expect(text).toBe('[附图 1 张]')
  expect(validImages(images)).toBe(true)
  expect(validImages(['data:image/svg+xml;base64,YQ=='])).toBe(false)
  expect(codexInput(text, images)[1]).toEqual({ type: 'image', url })
  expect(claudeInput(text, images)[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } })
})

import { readAttachment } from '../../src/renderer/attachments'
it('reads dropped source files as UTF-8 and rejects binaries', async () => {
  const file = await readAttachment(new File(['const 名 = 1'], 'a.ts'))
  expect(composePrompt('检查', [file]).text).toBe('检查\n\n文件 a.ts\nconst 名 = 1')
  await expect(readAttachment(new File(['\0'], 'binary'))).rejects.toThrow('UTF-8')
})

import { mentionAt } from '../../src/renderer/mentions'
it('detects @ at the cursor and ignores emails or a completed reference', () => {
  expect(mentionAt('看 @Src/文件 继续', 9)).toEqual({ start: 2, query: 'src/文件' })
  expect(mentionAt('a@b', 3)).toBeNull()
  expect(mentionAt('@a ', 3)).toBeNull()
})

import { exportMarkdown } from '../../src/main/conversation-export'
it('exports headings, times, markdown and fenced content with a limited history warning', () => {
  const item = { turnId: 't', id: 'u', title: '', text: '~~~', timestamp: 1800000000000 }
  const md = exportMarkdown({ limitedHistory: true, items: [{ ...item, kind: 'user' }, { ...item, kind: 'agent', text: '**answer**' }] }, '标题', 'Claude')
  expect(md).toContain('仅导出')
  expect(md).toContain('~~~~\n~~~\n~~~~')
  expect(md).toContain('## Claude · ' + new Date(item.timestamp).toISOString() + '\n\n**answer**')
})

import { DiffView } from '../../src/renderer/diff-view'
it('separates diff headers from added and removed lines', () => {
  const html = renderToStaticMarkup(createElement(DiffView, { text: '--- a\n+++ b\n-old\n+new' }))
  expect(html.match(/diff-header/g)).toHaveLength(2)
  expect(html).toContain('diff-removed">-old')
  expect(html).toContain('diff-added">+new')
})

import { FileContext, workspacePath } from '../../src/renderer/file-links'
it('links workspace files in prose, markdown and inline code, excluding outside paths and code blocks', () => {
  const cwd = 'D:/project'
  expect(workspacePath('D:/project/src/a.ts:2', cwd)).toBe('src/a.ts')
  for (const path of ['../private', 'C:/outside', '%2e%2e/file', 'https://site']) expect(workspacePath(path, cwd)).toBeUndefined()
  const text = '看 src/one.ts 和 `src/two.ts`、[链接](D:/project/a%20b.md#L2)\n\n~~~\nsrc/no.ts\n~~~'
  const html = renderToStaticMarkup(createElement(FileContext.Provider, { value: { cwd, open() {} } }, createElement(ReplyText, { text })))
  expect(html.match(/title="打开 /g)).toHaveLength(3)
  expect(html).toContain('打开 a b.md')
})

import { visibleMessages } from '../../src/renderer/message-list'
it('virtualizes long conversations but retains the offscreen search hit for navigation', () => {
  const range = { startIndex: 70, endIndex: 78, count: 100, overscan: 3 }
  const rows = visibleMessages(range, 2)
  expect(rows[0]).toBe(2)
  expect(rows).toContain(81)
  expect(rows).not.toContain(20)
  expect(visibleMessages(range, 74)).toHaveLength(15)
})
