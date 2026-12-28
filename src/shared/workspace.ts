export const workspaceChannels = (kind: 'codex' | 'claude') => ({
  openTerminal: 'forgedesk:' + kind + ':workspace:open-terminal',
  startShell: 'forgedesk:' + kind + ':workspace:shell-start',
  writeShell: 'forgedesk:' + kind + ':workspace:shell-write',
  resizeShell: 'forgedesk:' + kind + ':workspace:shell-resize',
  closeShell: 'forgedesk:' + kind + ':workspace:shell-close',
  shellEvent: 'forgedesk:' + kind + ':workspace:shell-event',
  shellAck: 'forgedesk:' + kind + ':workspace:shell-ack',
  list: 'forgedesk:' + kind + ':workspace:list',
  read: 'forgedesk:' + kind + ':workspace:read',
  image: 'forgedesk:' + kind + ':workspace:image',
  openLink: 'forgedesk:' + kind + ':workspace:open-link',
  write: 'forgedesk:' + kind + ':workspace:write',
  gitStatus: 'forgedesk:' + kind + ':workspace:git-status',
  gitDiff: 'forgedesk:' + kind + ':workspace:git-diff',
  gitStage: 'forgedesk:' + kind + ':workspace:git-stage',
  gitCommit: 'forgedesk:' + kind + ':workspace:git-commit',
  gitPush: 'forgedesk:' + kind + ':workspace:git-push',
  gitConfig: 'forgedesk:' + kind + ':workspace:git-config',
  saveGitConfig: 'forgedesk:' + kind + ':workspace:save-git-config',
  checkGitConnection: 'forgedesk:' + kind + ':workspace:check-git-connection',
} as const)

export interface WorkspaceEntry { name: string; path: string; directory: boolean; size?: number }
export interface GitChange { path: string; originalPath?: string; status: string; staged: boolean; unstaged: boolean; untracked: boolean }
// null means the file does not exist on that side. Empty files have an empty string.
export interface FileComparison { before: string | null; after: string | null; originalPath?: string }
export interface GitStatus { root: string | null; branch: string; changes: GitChange[]; stagedCount: number }
export interface GitConfig { root: string | null; remoteUrl: string; userName: string; userEmail: string; useSystemProxy: boolean; systemProxy: string }
export interface GitConfigInput { remoteUrl: string; userName: string; userEmail: string; useSystemProxy: boolean }
export interface GitConnectionResult { ok: boolean; message: string; refs?: number }
export type ShellEvent = { id: string; data: string } | { id: string; exitCode: number }
export interface WorkspaceApi {
  openTerminal: () => Promise<void>
  startShell: (id: string, cwd: string, cols: number, rows: number) => Promise<void>
  writeShell: (id: string, data: string) => Promise<void>
  resizeShell: (id: string, cols: number, rows: number) => Promise<void>
  closeShell: (id: string) => Promise<void>
  acknowledgeShell: (id: string, length: number) => Promise<void>
  onShellEvent: (id: string, listener: (event: ShellEvent) => void) => () => void
  list: (path?: string) => Promise<WorkspaceEntry[]>
  read: (path: string, cwd: string) => Promise<string>
  image: (path: string, cwd: string) => Promise<string>
  openLink: (url: string) => Promise<void>
  write: (path: string, content: string, cwd: string) => Promise<void>
  gitStatus: () => Promise<GitStatus>
  gitDiff: (path: string, cwd: string) => Promise<FileComparison>
  gitStage: (paths: string[]) => Promise<GitStatus>
  gitCommit: (message: string) => Promise<GitStatus>
  gitPush: (cwd: string, branch: string) => Promise<string>
  gitConfig: () => Promise<GitConfig>
  saveGitConfig: (config: GitConfigInput) => Promise<GitConfig>
  checkGitConnection: (remoteUrl: string, useSystemProxy: boolean) => Promise<GitConnectionResult>
}
