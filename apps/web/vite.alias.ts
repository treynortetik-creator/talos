import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Radix's scroll lock injects a <style> element, which `style-src 'self'` blocks (#852): the app's own singleton replaces it. */
export const STYLE_SINGLETON_ALIAS = {
  'react-style-singleton': fileURLToPath(new URL('./src/ui/styleSingleton.ts', import.meta.url)),
}

/**
 * For the web tests only. Node would load these two packages' CommonJS builds, which cannot be aliased, so they are bundled by
 * the test runner (vitest.config.ts) and pointed at the module build the browser build uses.
 */
export function scrollLockModuleEntries(): Array<{ find: RegExp; replacement: string }> {
  const fromDialog = createRequire(createRequire(import.meta.url).resolve('@radix-ui/react-dialog'))
  const dist = (name: string) => join(dirname(fromDialog.resolve(`${name}/package.json`)), 'dist', 'es2015')
  return [
    { find: /^react-remove-scroll$/, replacement: join(dist('react-remove-scroll'), 'index.js') },
    { find: /^react-remove-scroll-bar$/, replacement: join(dist('react-remove-scroll-bar'), 'index.js') },
    {
      find: /^react-remove-scroll-bar\/constants$/,
      replacement: join(dist('react-remove-scroll-bar'), 'constants.js'),
    },
  ]
}
