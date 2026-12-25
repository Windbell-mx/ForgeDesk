export const RELEASES_URL = 'https://github.com/Windbell-mx/ForgeDesk/releases'
export const UPDATE_CHANNELS = {
  version: 'forgedesk:updates:version',
  check: 'forgedesk:updates:check',
  open: 'forgedesk:updates:open',
} as const

export interface UpdatesApi {
  version: () => Promise<string>
  check: () => Promise<string>
  openReleases: () => Promise<void>
}
