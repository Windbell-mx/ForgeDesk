import { contextBridge, ipcRenderer } from 'electron'
import { CLEAR_LOGS_CHANNEL, COPY_TEXT_CHANNEL, DIAGNOSTICS_CHANNEL, LOGS_CHANNEL, type ForgeDeskApi } from '../shared/diagnostics'
import { THEME_CHANNELS } from '../shared/appearance'
import { workspaceChannels } from '../shared/workspace'
import { UPDATE_CHANNELS } from '../shared/updates'

import { CLAUDE_CHANNELS, CODEX_CHANNELS, CODEX_SANDBOX_CHANNELS, type ChatApi } from '../shared/chat'

function chatApi(channels: typeof CLAUDE_CHANNELS | typeof CODEX_CHANNELS, workspace: ReturnType<typeof workspaceChannels>): ChatApi {
  return {
    workspace: {
      openTerminal: () => ipcRenderer.invoke(workspace.openTerminal),
      list: (path) => path === undefined ? ipcRenderer.invoke(workspace.list) : ipcRenderer.invoke(workspace.list, path),
      read: (path) => ipcRenderer.invoke(workspace.read, path),
      write: (path, content) => ipcRenderer.invoke(workspace.write, path, content),
      gitStatus: () => ipcRenderer.invoke(workspace.gitStatus),
      gitStage: (paths) => ipcRenderer.invoke(workspace.gitStage, paths),
      gitCommit: (message) => ipcRenderer.invoke(workspace.gitCommit, message),
      gitConfig: () => ipcRenderer.invoke(workspace.gitConfig),
      saveGitConfig: (config) => ipcRenderer.invoke(workspace.saveGitConfig, config),
      checkGitConnection: (remoteUrl, useSystemProxy) => ipcRenderer.invoke(workspace.checkGitConnection, remoteUrl, useSystemProxy),
    },
    snapshot: (after) => after === undefined ? ipcRenderer.invoke(channels.snapshot) : ipcRenderer.invoke(channels.snapshot, after),
    create: () => ipcRenderer.invoke(channels.create),
    resume: (id) => ipcRenderer.invoke(channels.resume, id),
    send: (text, selection) => ipcRenderer.invoke(channels.send, text, selection),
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


