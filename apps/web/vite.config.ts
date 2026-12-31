// Vite + Tailwind + the PWA plugin (injectManifest: the service worker is src/sw.ts). The manifest is
// public/manifest.webmanifest, linked from index.html.
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { STYLE_SINGLETON_ALIAS } from './vite.alias.ts'
import { brandPlugin } from './vite.brand.ts'
import { KIT_FILES } from './vite.kit.ts'
import { precachePolicy } from './vite.shell.ts'

// Playwright's relay-backed server proxies the API, media and the socket to the test harness.
const relay = process.env.TALOS_E2E_RELAY

/**
 * `vite preview` serves only the browser tests (production serves the web from the relay). Node closes a connection idle
 * for 5 s, and a test's page.route proxy (route.fetch, a keep-alive client) can send on one at that moment and read
 * ECONNRESET: WebKit tests under load saw it on assets (1158624, d4167e0; locally 2-4 in 264 runs, 0 in 264 with this).
 * Idle connections stay open instead; the server is stopped when the run ends.
 */
const previewKeepsIdle = {
  name: 'talos-preview-keeps-idle',
  configurePreviewServer(server: { httpServer: unknown }) {
    ;(server.httpServer as import('node:http').Server).keepAliveTimeout = 0
  },
}

/** Vite's own helper imports a part even when a file of it did not come, and WebKit never asks for such a part again. */
const partFiles = {
  name: 'talos-part-files',
  apply: 'build' as const,
  enforce: 'pre' as const,
  load(id: string) {
    if (id !== '\0vite/preload-helper.js') return
    const file = fileURLToPath(new URL('./src/lib/partFiles.ts', import.meta.url))
    return { code: `export { loadPart as __vitePreload } from ${JSON.stringify(file)}`, moduleSideEffects: false }
  },
  // A part whose list names a file that is not there could never open (an import() of only a stylesheet: Vite drops its script).
  writeBundle(_options, bundle) {
    const map = bundle['importmap.json']
    const names = JSON.parse(map?.type === 'asset' ? String(map.source) : '{"imports":{}}').imports
    let lists = 0
    for (const chunk of Object.values(bundle)) {
      const list = chunk.type === 'chunk' && /__vite__mapDeps=.*?m\.f=(\[.*?\])/.exec(chunk.code)?.[1]
      if (!list) continue
      lists++
      for (const file of JSON.parse(list) as string[])
        if (!bundle[(names[`/${file}`] ?? `/${file}`).slice(1)])
          this.error(`${chunk.fileName} needs ${file}, which the build did not write`)
    }
    if (!lists) this.error('found no list of the files a part needs: Vite writes them another way now')
  },
} satisfies Plugin

const precache = precachePolicy()

export default defineConfig({
  define: KIT_FILES,
  resolve: { alias: STYLE_SINGLETON_ALIAS },
  plugins: [
    previewKeepsIdle,
    partFiles,
    react(),
    tailwindcss(),
    brandPlugin(process.env.VITE_BRAND),
    precache.plugin,
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectRegister: false,
      manifest: false,
      injectManifest: {
        globPatterns: ['**/*.{js,mjs,css,html,png,svg,ico,woff2,webmanifest,pfb,ttf,bcmap}'],
        globIgnores: ['**/talos-icon-1024.png'],
        // Everything built is precached except the deny-list (vite.shell.ts); those files are cached when first used (sw.ts, runtimeAssets.ts).
        manifestTransforms: [precache.transform],
      },
      devOptions: { enabled: true, type: 'module', navigateFallback: 'index.html' },
    }),
  ],
  server: {
    port: 5173,
    ...(relay
      ? {
          proxy: {
            '/api': relay,
            '/media': relay,
            '/__test': relay,
            '/ws': { target: relay.replace(/^http/, 'ws'), ws: true },
          },
        }
      : {}),
  },
  // assetsInlineLimit 0: no `data:` fonts (the spec CSP is font-src 'self').
  build: {
    target: 'es2022',
    chunkImportMap: true,
    // Vite names no file for a part that is a single one: partFiles.ts needs that one too.
    modulePreload: { resolveDependencies: (file, deps) => (deps.length ? deps : [file]) },
    rolldownOptions: {
      output: {
        codeSplitting: {
          // The start in about ten files: one for every combination shared with a lazy screen was over a hundred requests.
          // What changes at a different pace stays apart, so an update fetches only that part again.
          groups: [
            { name: 'react', test: /\/node_modules\/(?:react|react-dom|scheduler|react-router)\// },
            { name: 'schema', test: /\/node_modules\/zod\// },
            { name: 'platform', test: /\/src\/lib\/platform\.ts$/ },
            { name: 'protocol', test: /\/packages\/protocol\/src\/frames\.ts$/ },
            { name: 'controls', test: /\/node_modules\/@radix-ui\/react-(dialog|popover|toast)\// },
            { name: 'connection', test: /\/lib\/socketClient\.ts$/ },
            { name: 'start', test: /\/src\/main\.tsx$/ },
            { name: 'markdown', test: /\/lib\/markdown\.ts$/ },
          ],
        },
      },
    },
    assetsInlineLimit: 0,
    // Maps are built so a fixer can read a minified stack, but carry no link from the bundle and are never served (the relay refuses .map).
    sourcemap: 'hidden',
  },
})
