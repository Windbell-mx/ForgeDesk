import { defineConfig } from '@playwright/test'

export default defineConfig({ testDir: 'tests/smoke', workers: 1, timeout: 45_000 })
