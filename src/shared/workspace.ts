export const workspaceChannels = (kind: 'codex' | 'claude') => ({
  openTerminal: 'forgedesk:' + kind + ':workspace:open-terminal',
  list: 'forgedesk:' + kind + ':workspace:list',
  read: 'forgedesk:' + kind + ':workspace:read',
  write: 'forgedesk:' + kind + ':workspace:write',
  gitStatus: 'forgedesk:' + kind + ':workspace:git-status',
  gitStage: 'forgedesk:' + kind + ':workspace:git-stage',
  gitCommit: 'forgedesk:' + kind + ':workspace:git-commit',
  gitConfig: 'forgedesk:' + kind + ':workspace:git-config',
  saveGitConfig: 'forgedesk:' + kind + ':workspace:save-git-config',
  checkGitConnection: 'forgedesk:' + kind + ':workspace:check-git-connection',
} as const)

export interface WorkspaceEntry { name: string; path: string; directory: boolean; size?: number }
export interface GitChange { path: string; status: string; staged: boolean; unstaged: boolean; untracked: boolean }
export interface GitStatus { root: string | null; branch: string; changes: GitChange[]; stagedCount: number }
export interface GitConfig { root: string | null; remoteUrl: string; userName: string; userEmail: string; useSystemProxy: boolean; systemProxy: string }
export interface GitConfigInput { remoteUrl: string; userName: string; userEmail: string; useSystemProxy: boolean }
export interface GitConnectionResult { ok: boolean; message: string; refs?: number }
export interface WorkspaceApi {
  openTerminal: () => Promise<void>
  list: (path?: string) => Promise<WorkspaceEntry[]>
  read: (path: string) => Promise<string>
  write: (path: string, content: string) => Promise<void>
  gitStatus: () => Promise<GitStatus>
  gitStage: (paths: string[]) => Promise<GitStatus>
  gitCommit: (message: string) => Promise<GitStatus>
  gitConfig: () => Promise<GitConfig>
  saveGitConfig: (config: GitConfigInput) => Promise<GitConfig>
  checkGitConnection: (remoteUrl: string, useSystemProxy: boolean) => Promise<GitConnectionResult>
}
