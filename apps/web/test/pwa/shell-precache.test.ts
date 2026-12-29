// @vitest-environment node
// What the service worker keeps for an offline start (vite.shell.ts): every built file, minus the heavy lazy chunks.
import { describe, expect, it, vi } from 'vitest'
import { type BuiltFile, heavyFiles, precachePolicy } from '../../vite.shell.ts'

// the config is read, not built: the plugins it would load for a build stand aside, and the service worker's hands back its options
vi.mock('vite-plugin-pwa', () => ({ VitePWA: (options: object) => options }))
vi.mock('@vitejs/plugin-react', () => ({ default: () => ({}) }))
vi.mock('@tailwindcss/vite', () => ({ default: () => ({}) }))

const chunk = (facadeModuleId: string, imports?: string[]): BuiltFile => ({ type: 'chunk', facadeModuleId, imports })
const ENGINE = '/app/src/features/look/engine.ts'

describe('the files kept for an offline start', () => {
  it('leaves out only the heavy chunks, never a file that a kept script cannot load without', () => {
    const heavy = heavyFiles({
      'assets/index.js': chunk('/app/src/main.tsx', ['assets/shared.js']),
      'assets/shared.js': chunk('/app/node_modules/temml/index.js'), // heavy by itself, but the start needs it
      'assets/EnrollPage.js': chunk('/app/src/features/auth/EnrollPage.tsx'),
      'assets/engine.js': chunk('/app/src/ui/engine.ts'), // named like the heavy one
      'assets/pdf.js': chunk('/app/src/features/threads/pdfDocument.ts'),
      'assets/engine-2.js': chunk(ENGINE),
    })
    expect([...heavy]).toEqual(['assets/engine-2.js'])
  })

  it('keeps the page, the scripts and the styles, and drops what no start needs', () => {
    const urls = ['index.html', 'manifest.webmanifest', 'assets/CardView.js', 'assets/index.css']
    const all = [...urls, 'brand/mascot/idle.png', 'assets/78-H.bcmap']
    const { manifest } = precachePolicy().transform(all.map((url) => ({ url, size: 1, revision: null })))
    expect(manifest.map((e) => e.url)).toEqual(urls)
  })

  it('the build applies that rule to every kind of file a start loads', async () => {
    const { default: config } = await import('../../vite.config.ts')
    const pwa = (
      config.plugins as { injectManifest?: { globPatterns: string[]; manifestTransforms: unknown[] } }[]
    ).find((p) => p.injectManifest)?.injectManifest
    for (const kind of ['js', 'css', 'html', 'svg', 'woff2', 'webmanifest', 'mjs', 'ttf', 'pfb', 'bcmap'])
      expect(pwa?.globPatterns.join()).toMatch(new RegExp(`[{,]${kind}[,}]`))
    expect(pwa?.manifestTransforms).toHaveLength(1)
  })
})
