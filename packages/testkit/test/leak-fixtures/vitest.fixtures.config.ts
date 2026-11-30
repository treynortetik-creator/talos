// Runs only the leaking fixtures of this folder, with the same setup file every project of the root vitest.config.ts has
// (../leak-guard-vitest.test.ts starts it in a child process and reads what the guard says).
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['*.fixture.ts'],
    setupFiles: [fileURLToPath(new URL('../../../../vitest.leak-guard.ts', import.meta.url))],
  },
})
