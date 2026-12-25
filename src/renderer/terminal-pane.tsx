import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { WorkspaceApi } from '../shared/workspace'

function palette(dark: boolean) {
  return dark ? {
    background: '#232428', foreground: '#f2f2f5', cursor: '#c4b5fd', selectionBackground: '#594b82',
  } : {
    background: '#ffffff', foreground: '#22242a', cursor: '#6144ad', selectionBackground: '#d9cefa',
    white: '#333843', brightWhite: '#22242a', brightYellow: '#886000', brightGreen: '#107347',
    brightCyan: '#006b78', brightBlue: '#2254aa', brightMagenta: '#953299', brightRed: '#b02a39',
  }
}

interface TerminalProps {
  api: WorkspaceApi; cwd: string; id: string; active: boolean; onExit: (id: string) => void
}

export default function TerminalPane({ api, cwd, id, active, onExit }: TerminalProps) {
  const host = useRef<HTMLDivElement>(null)
  const activate = useRef<() => void>(undefined)
  const [error, setError] = useState('')

  useEffect(() => {
    const element = host.current!
    const scheme = matchMedia('(prefers-color-scheme: dark)')
    const style = getComputedStyle(document.documentElement)
    const fonts = () => ({ fontFamily: style.getPropertyValue('--editor-font-family').trim(),
      fontSize: parseInt(style.getPropertyValue('--editor-font-size'), 10) })
    const terminal = new Terminal({ ...fonts(), theme: palette(scheme.matches), cursorBlink: true,
      scrollback: 5000, minimumContrastRatio: 4.5, lineHeight: 1.18 })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(element)
    let running = true
    const resize = () => {
      if (element.clientWidth && element.clientHeight) fit.fit()
    }
    resize()
    activate.current = () => { resize(); terminal.focus() }
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    const preferences = new MutationObserver(() => { terminal.options = fonts(); resize() })
    preferences.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    const theme = () => { terminal.options.theme = palette(scheme.matches) }
    scheme.addEventListener('change', theme)

    const finish = (message: string) => {
      if (!running) return
      running = false
      terminal.options.disableStdin = true
      terminal.writeln(`\r\n[${message}]`)
      onExit(id)
    }
    // Subscribe before spawning so the first prompt cannot race the IPC response.
    const unsubscribe = api.onShellEvent(id, event => {
      if (!running) return
      if ('exitCode' in event) { finish(`PowerShell 已退出，退出码：${event.exitCode}`); return }
      terminal.write(event.data, () => {
        if (running) void api.acknowledgeShell(id, event.data.length).catch(() => {})
      })
    })
    void api.startShell(id, cwd, terminal.cols, terminal.rows).catch(reason => {
      finish(String(reason).includes('最多同时') ? '已达到终端数量上限，请先关闭其他终端。' : '无法启动 PowerShell，请检查工作目录和系统环境。')
    })
    terminal.onResize(({ cols, rows }) => {
      if (running) void api.resizeShell(id, cols, rows).catch(() => {})
    })
    terminal.onData(data => {
      if (!running) return
      setError('')
      for (let i = 0; i < data.length; i += 65536) {
        void api.writeShell(id, data.slice(i, i + 65536)).catch(() => {
          if (running) setError('终端输入失败，请检查当前工作目录。')
        })
      }
    })
    terminal.attachCustomKeyEventHandler(event => {
      if (!event.ctrlKey || event.altKey) return true
      const key = event.key.toLowerCase()
      if (key === 'v') return false // Let Chromium deliver the native paste event to xterm.
      if (key !== 'c' || !terminal.hasSelection()) return true
      if (event.type === 'keydown') {
        event.preventDefault()
        void window.forgeDesk.copyText(terminal.getSelection()).catch(() => setError('复制失败，请重试。'))
        terminal.clearSelection()
      }
      return false
    })
    return () => {
      running = false
      activate.current = undefined
      unsubscribe()
      observer.disconnect()
      preferences.disconnect()
      scheme.removeEventListener('change', theme)
      terminal.dispose()
      void api.closeShell(id).catch(() => {})
    }
  }, [api, cwd, id, onExit])

  useEffect(() => { if (active) activate.current?.() }, [active])
  return <section className="terminal-pane" aria-label="PowerShell 终端">
    <div className="terminal-host" ref={host} />
    {error && <p className="workspace-message error-text" role="alert">{error}</p>}
  </section>
}
