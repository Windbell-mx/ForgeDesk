import type { FileComparison, WorkspaceApi } from './workspace'
export const CODEX_CHANNELS = {
  snapshot: 'forgedesk:codex:snapshot',
  update: 'forgedesk:codex:update',
  export: 'forgedesk:codex:export',
  diff: 'forgedesk:codex:diff',
  undo: 'forgedesk:codex:undo',
  create: 'forgedesk:codex:create',
  resume: 'forgedesk:codex:resume',
  send: 'forgedesk:codex:send',
  decide: 'forgedesk:codex:decide',
  interrupt: 'forgedesk:codex:interrupt',
  renameSession: 'forgedesk:codex:rename-session',
  deleteSession: 'forgedesk:codex:delete-session',
} as const

export const CODEX_SANDBOX_CHANNELS = {
  check: 'forgedesk:codex:sandbox-check',
  configure: 'forgedesk:codex:sandbox-configure',
} as const

export type SandboxStatus = 'ready' | 'notConfigured' | 'updateRequired' | 'unsupported'
export interface CodexSandboxApi {
  check: () => Promise<SandboxStatus>
  configure: () => Promise<SandboxStatus>
}

export const CLAUDE_CHANNELS = {
  snapshot: 'forgedesk:claude:snapshot',
  update: 'forgedesk:claude:update',
  export: 'forgedesk:claude:export',
  diff: 'forgedesk:claude:diff',
  undo: 'forgedesk:claude:undo',
  create: 'forgedesk:claude:create',
  resume: 'forgedesk:claude:resume',
  send: 'forgedesk:claude:send',
  decide: 'forgedesk:claude:decide',
  interrupt: 'forgedesk:claude:interrupt',
  renameSession: 'forgedesk:claude:rename-session',
  deleteSession: 'forgedesk:claude:delete-session',
} as const

export const MAX_PROMPT = 16_000
export type Decision = 'accept' | 'decline' | 'cancel'
export type SessionStatus = 'idle' | 'starting' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'interrupted' | 'unknown'
export interface ChatSession {
  id: string
  title: string
  cwd: string
  status: SessionStatus
}
export interface TimelineItem {
  turnId: string
  id: string
  kind: 'user' | 'agent' | 'command' | 'files' | 'diff' | 'tool' | 'reasoningSummary'
  title: string
  text: string
  timestamp?: number // Unix milliseconds
  executionId?: string
  turnEndFallback?: boolean
  status?: string
  command?: { line: string; cwd?: string; exitCode?: number }
}
export interface ChatExecution {
  id: string
  status: SessionStatus
  startedAt: number
  endedAt: number | null
}
export interface FileChangeSummary {
  limited: boolean
  files: { path: string; status: string; confirmed: boolean; restored: boolean }[]
}
export interface TurnStats extends ChatExecution { turnId: string; tokens: number | null; changes?: FileChangeSummary }
export interface Approval {
  token: string
  kind: 'command' | 'files'
  turnId: string
  itemId: string
  cwd: string
  reason: string
  detail: string
  canAccept: boolean
}
export interface ChatSnapshot {
  revision: number
  sessions: ChatSession[]
  selectedId: string | null
  connected: boolean
  busy: boolean
  canInterrupt: boolean
  execution: ChatExecution | null
  turns: TurnStats[]
  notices: string[]
  items: TimelineItem[]
  approvals: Approval[]
  limitedHistory: boolean
  sandbox?: SandboxStatus
  models: ChatModel[]
  approvalModes: { value: string; label: string }[]
  tokenUsage: TokenUsage
}
export interface ChatModel { id: string; name: string; efforts: string[]; defaultEffort: string }
export interface TokenUsage { input: number; output: number; total: number }
export type ApprovalMode = 'on-request' | 'never' | 'acceptEdits' | 'plan' | 'dontAsk' | 'bypassPermissions'
export interface ModelSelection { model: string; effort: string; approvalMode?: ApprovalMode }
export interface ChatApi {
  workspace: WorkspaceApi
  snapshot: (after?: number) => Promise<ChatSnapshot | null>
  onUpdate: (listener: (state: import('./chat-update').ChatUpdate) => void) => () => void
  exportMarkdown: (sessionId: string) => Promise<boolean>
  diff: (sessionId: string, executionId: string, path: string) => Promise<FileComparison>
  undo: (sessionId: string, executionId: string, path: string | null) => Promise<string[]>
  create: () => Promise<void>
  resume: (sessionId: string) => Promise<void>
  send: (text: string, selection?: ModelSelection, images?: string[]) => Promise<void>
  interrupt: () => Promise<void>
  renameSession: (sessionId: string, title: string) => Promise<void>
  deleteSession: (sessionId: string) => Promise<void>
  decide: (token: string, decision: Decision) => Promise<void>
}
