import { readdirSync } from 'node:fs'

/**
 * The names of the files the kit puts at the top of the agent's folder, read from kit/ when the web app is built (vite.config.ts) or
 * tested (vitest.config.ts), so the list is always the kit's own. In lower case; hidden ones are never listed in the app.
 */
export const KIT_FILES = {
  __KIT_FILES__: JSON.stringify(
    readdirSync(new URL('../../kit', import.meta.url), { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name.toLowerCase()),
  ),
}
