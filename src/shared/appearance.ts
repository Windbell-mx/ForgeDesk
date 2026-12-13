export const THEME_CHANNELS = {
  read: 'forgedesk:appearance:read',
  set: 'forgedesk:appearance:set',
} as const

export type ThemeMode = 'system' | 'light' | 'dark'

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark'
}

export interface AppearanceApi {
  read: () => Promise<ThemeMode>
  set: (mode: ThemeMode) => Promise<ThemeMode>
}
