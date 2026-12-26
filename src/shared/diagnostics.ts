import type { ChatApi, CodexSandboxApi } from './chat'
import type { AppearanceApi } from './appearance'
import type { UpdatesApi } from './updates'

export const DIAGNOSTICS_CHANNEL = 'forgedesk:diagnostics:read'
export const LOGS_CHANNEL = 'forgedesk:diagnostics:logs'
export const CLEAR_LOGS_CHANNEL = 'forgedesk:diagnostics:clear-logs'
export const COPY_TEXT_CHANNEL = 'forgedesk:clipboard:write-text'

export interface ApplicationLogEvent { id: string; time: string; category: 'session' | 'request' | 'command'; agent?: 'codex' | 'claude'; action: string; sessionId?: string; sessionTitle?: string; executionId?: string; details?: Record<string, string | number | boolean | null> }
export interface ApplicationLogs { path: string; events: ApplicationLogEvent[] }

export type AgentKind = 'codex' | 'claude'
export type CliProbe =
  | { kind: AgentKind; status: 'ready'; version: string; path: string; npmPrefix?: string }
  | { kind: AgentKind; status: 'missing' }
  | { kind: AgentKind; status: 'unsupported' | 'error'; path: string }

export interface Diagnostics {
  appVersion: string
  database: { status: 'ready'; schemaVersion: number } | { status: 'error' }
  agents: CliProbe[]
}

export interface ForgeDeskApi {
  updates: UpdatesApi
  copyText: (text: string) => Promise<void>
  appearance: AppearanceApi
  codex: ChatApi
  codexSandbox?: CodexSandboxApi
  claude: ChatApi
  getDiagnostics: () => Promise<Diagnostics>
  getLogs: () => Promise<ApplicationLogs>
  clearLogs: () => Promise<void>
}



