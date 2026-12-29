// Vite + Tailwind + the PWA plugin (injectManifest: the service worker is src/sw.ts). The manifest is
// public/manifest.webmanifest, linked from index.html.
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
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

const precache = precachePolicy()

export default defineConfig({
  define: KIT_FILES,
  resolve: { alias: STYLE_SINGLETON_ALIAS },
  plugins: [
    previewKeepsIdle,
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
    // Otherwise a change in platform.ts also ships the whole protocol again.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'platform', test: /\/src\/lib\/platform\.ts$/, includeDependenciesRecursively: false }],
        },
      },
    },
    assetsInlineLimit: 0,
    // Maps are built so a fixer can read a minified stack, but carry no link from the bundle and are never served (the relay refuses .map).
    sourcemap: 'hidden',
  },
})
