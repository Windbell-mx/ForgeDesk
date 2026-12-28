import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: { build: { rollupOptions: { input: resolve('src/main/index.ts') } } },
  preload: {
    build: { rollupOptions: { input: resolve('src/preload/index.ts'), output: { format: 'cjs', entryFileNames: 'index.cjs' } } },
  },
  renderer: {
    root: 'src/renderer',
    build: { minify: true },
    plugins: [react(), tailwindcss(), {
      name: 'forgedesk-renderer-csp',
      apply: 'build',
      transformIndexHtml: () => [{
        tag: 'meta', injectTo: 'head-prepend', attrs: {
          'http-equiv': 'Content-Security-Policy',
          // xterm creates per-terminal style elements for character metrics and ANSI colors.
          content: "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; img-src 'self' data: https:; base-uri 'none'; form-action 'none'",
        },
      }],
    }],
  },
})
