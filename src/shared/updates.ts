import type { AgentKind } from './diagnostics'

export const RELEASES_URL = 'https://github.com/Windbell-mx/ForgeDesk/releases'
export const UPDATE_CHANNELS = {
  version: 'forgedesk:updates:version',
  check: 'forgedesk:updates:check',
  open: 'forgedesk:updates:open',
  checkAgent: 'forgedesk:updates:check-agent',
  installAgent: 'forgedesk:updates:install-agent',
} as const

export const agentNames = { codex: 'Codex CLI', claude: 'Claude Code CLI' } as const
export interface AgentUpdate {
  current?: string
  latest?: string
  npm?: boolean
  available?: boolean
  message: string
  error?: boolean
}

export interface UpdatesApi {
  version: () => Promise<string>
  check: () => Promise<string>
  openReleases: () => Promise<void>
  checkAgent: (kind: AgentKind) => Promise<AgentUpdate>
  installAgent: (kind: AgentKind) => Promise<AgentUpdate>
}
