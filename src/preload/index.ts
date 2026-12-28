import { contextBridge, ipcRenderer } from 'electron'
import { CLEAR_LOGS_CHANNEL, COPY_TEXT_CHANNEL, DIAGNOSTICS_CHANNEL, LOGS_CHANNEL, type ForgeDeskApi } from '../shared/diagnostics'
import { THEME_CHANNELS } from '../shared/appearance'
import { workspaceChannels, type ShellEvent } from '../shared/workspace'
import { UPDATE_CHANNELS } from '../shared/updates'

import { CLAUDE_CHANNELS, CODEX_CHANNELS, CODEX_SANDBOX_CHANNELS, type ChatApi } from '../shared/chat'

function chatApi(channels: typeof CLAUDE_CHANNELS | typeof CODEX_CHANNELS, workspace: ReturnType<typeof workspaceChannels>): ChatApi {
  // Route output before crossing the context bridge, even with many open tabs.
  const listeners = new Map<string, (event: ShellEvent) => void>()
  ipcRenderer.on(workspace.shellEvent, (_, event: ShellEvent) => listeners.get(event.id)?.(event))
  return {
    workspace: {
      openTerminal: () => ipcRenderer.invoke(workspace.openTerminal),
      startShell: (id, cwd, cols, rows) => ipcRenderer.invoke(workspace.startShell, id, cwd, cols, rows),
      writeShell: (id, data) => ipcRenderer.invoke(workspace.writeShell, id, data),
      resizeShell: (id, cols, rows) => ipcRenderer.invoke(workspace.resizeShell, id, cols, rows),
      closeShell: id => ipcRenderer.invoke(workspace.closeShell, id),
      acknowledgeShell: (id, length) => ipcRenderer.invoke(workspace.shellAck, id, length),
      onShellEvent: (id, listener) => {
        listeners.set(id, listener)
        return () => { listeners.delete(id) }
      },
      list: (path) => path === undefined ? ipcRenderer.invoke(workspace.list) : ipcRenderer.invoke(workspace.list, path),
      read: (path, cwd) => ipcRenderer.invoke(workspace.read, path, cwd),
      image: (path, cwd) => ipcRenderer.invoke(workspace.image, path, cwd),
      openLink: url => ipcRenderer.invoke(workspace.openLink, url),
      write: (path, content, cwd) => ipcRenderer.invoke(workspace.write, path, content, cwd),
      gitStatus: () => ipcRenderer.invoke(workspace.gitStatus),
      gitDiff: (path, cwd) => ipcRenderer.invoke(workspace.gitDiff, path, cwd),
      gitStage: (paths) => ipcRenderer.invoke(workspace.gitStage, paths),
      gitCommit: (message) => ipcRenderer.invoke(workspace.gitCommit, message),
      gitPush: (cwd, branch) => ipcRenderer.invoke(workspace.gitPush, cwd, branch),
      gitConfig: () => ipcRenderer.invoke(workspace.gitConfig),
      saveGitConfig: (config) => ipcRenderer.invoke(workspace.saveGitConfig, config),
      checkGitConnection: (remoteUrl, useSystemProxy) => ipcRenderer.invoke(workspace.checkGitConnection, remoteUrl, useSystemProxy),
    },
    snapshot: (after) => after === undefined ? ipcRenderer.invoke(channels.snapshot) : ipcRenderer.invoke(channels.snapshot, after),
    create: () => ipcRenderer.invoke(channels.create),
    onUpdate: listener => {
      const receive = (_: unknown, state: import('../shared/chat-update').ChatUpdate) => listener(state)
      ipcRenderer.on(channels.update, receive)
      return () => { ipcRenderer.removeListener(channels.update, receive) }
    },
    exportMarkdown: id => ipcRenderer.invoke(channels.export, id),
    diff: (id, executionId, path) => ipcRenderer.invoke(channels.diff, id, executionId, path),
    undo: (id, executionId, path) => ipcRenderer.invoke(channels.undo, id, executionId, path),
    resume: (id) => ipcRenderer.invoke(channels.resume, id),
    send: (text, selection, images = []) => ipcRenderer.invoke(channels.send, text, selection, images),
    decide: (token, decision) => ipcRenderer.invoke(channels.decide, token, decision),
    interrupt: () => ipcRenderer.invoke(channels.interrupt),
    renameSession: (id, title) => ipcRenderer.invoke(channels.renameSession, id, title),
    deleteSession: (id) => ipcRenderer.invoke(channels.deleteSession, id),
  }
}

const api: ForgeDeskApi = {
  updates: {
    version: () => ipcRenderer.invoke(UPDATE_CHANNELS.version),
    check: () => ipcRenderer.invoke(UPDATE_CHANNELS.check),
    openReleases: () => ipcRenderer.invoke(UPDATE_CHANNELS.open),
    checkAgent: kind => ipcRenderer.invoke(UPDATE_CHANNELS.checkAgent, kind),
    installAgent: kind => ipcRenderer.invoke(UPDATE_CHANNELS.installAgent, kind),
  },
  copyText: text => ipcRenderer.invoke(COPY_TEXT_CHANNEL, text),
  appearance: {
    read: () => ipcRenderer.invoke(THEME_CHANNELS.read),
    set: (mode) => ipcRenderer.invoke(THEME_CHANNELS.set, mode),
  },
  codex: chatApi(CODEX_CHANNELS, workspaceChannels('codex')),
  ...(process.platform === 'win32' && { codexSandbox: {
    check: () => ipcRenderer.invoke(CODEX_SANDBOX_CHANNELS.check),
    configure: () => ipcRenderer.invoke(CODEX_SANDBOX_CHANNELS.configure),
  } }),
  claude: chatApi(CLAUDE_CHANNELS, workspaceChannels('claude')),
  getDiagnostics: () => ipcRenderer.invoke(DIAGNOSTICS_CHANNEL),
  getLogs: () => ipcRenderer.invoke(LOGS_CHANNEL),
  clearLogs: () => ipcRenderer.invoke(CLEAR_LOGS_CHANNEL),
}
contextBridge.exposeInMainWorld('forgeDesk', api)


