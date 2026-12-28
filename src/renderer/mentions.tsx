import { useEffect, useState, type RefObject, type KeyboardEvent } from 'react'
import type { WorkspaceApi } from '../shared/workspace'

export function mentionAt(text: string, cursor: number) {
  const match = text.slice(0, cursor).match(/(?:^|[\s\u3000])@([^\s@"]*)$/)
  return match ? { start: cursor - match[1]!.length - 1, query: match[1]!.toLowerCase() } : null
}

export function useMentions(api: WorkspaceApi, session: string | undefined, text: string,
  setText: (value: string) => void, ref: RefObject<HTMLTextAreaElement | null>) {
  const [cursor, setCursor] = useState(-1)
  const [paths, setPaths] = useState<string[]>([])
  const [selected, select] = useState(0)
  const mention = session && cursor >= 0 ? mentionAt(text, cursor) : null
  useEffect(() => { setPaths([]); setCursor(-1) }, [session])
  useEffect(() => {
    if (!mention) return
    let cancelled = false
    async function collect() {
      const dirs = ['']
      const found: string[] = []
      for (let i = 0; !cancelled && i < Math.min(200, dirs.length) && found.length < 5000; i++) {
        const entries = await api.list(dirs[i]).catch(() => [])
        for (const entry of entries) {
          if (!entry.directory) found.push(entry.path)
          else if (!['dist', 'build', 'release', 'out', 'coverage', '.venv'].includes(entry.name)) dirs.push(entry.path)
        }
        if (!cancelled && (i === 0 || i % 20 === 0)) setPaths([...found])
      }
      if (!cancelled) setPaths(found)
    }
    void collect()
    return () => { cancelled = true }
  }, [!!mention, session])
  const options = mention ? paths.filter(path => path.toLowerCase().includes(mention.query)).slice(0, 8) : []
  function insert(path: string) {
    if (!mention) return
    const before = text.slice(0, mention.start) + '@' + (/\s/.test(path) ? '"' + path + '"' : path) + ' '
    setText(before + text.slice(cursor))
    setCursor(-1)
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(before.length, before.length) })
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!mention || event.nativeEvent.isComposing || event.currentTarget.readOnly) return false
    if (event.key === 'Escape') setCursor(-1)
    else if (!options.length) return false
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') select((selected + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
    else if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) insert(options[selected] ?? options[0]!)
    else return false
    event.preventDefault()
    return true
  }
  const menu = mention && <div className="mention-menu" role="listbox" aria-label="引用项目文件">
    {!options.length && <span>未找到匹配项，输入项目路径或按 Esc 关闭</span>}
    {options.map((path, i) => <button type="button" role="option" key={path} aria-selected={i === selected}
      onMouseDown={event => event.preventDefault()} onClick={() => insert(path)}>{path}</button>)}
  </div>
  return { menu, key, update: (index: number) => { select(0); setCursor(index) } }
}
