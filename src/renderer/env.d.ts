/// <reference types="vite/client" />
import type { ForgeDeskApi } from '../shared/diagnostics'

declare global {
  interface Window { forgeDesk: ForgeDeskApi }
}
