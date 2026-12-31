// The service worker precaches every built file the app needs to start offline, minus a short deny-list of heavy lazy
// chunks and files a start never needs. Starting needs more than what index.html links: the routes (home, thread list,
// inbox, approval cards, share target, settings) are React.lazy chunks that the entry script imports on first
// render. The deny-list files are cached by sw.ts the first time they are fetched (features/pwa/runtimeAssets.ts).
import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'

type Entry = { url: string; size: number; revision: string | null }

/** What the policy reads of a bundler output file (rolldown's OutputChunk and OutputAsset both fit). */
export type BuiltFile = {
  type: 'chunk' | 'asset'
  facadeModuleId?: string | null
  imports?: string[]
  originalFileNames?: string[]
  viteMetadata?: { importedCss: Set<string> }
}

/**
 * Heavy lazy chunks, matched by the module a chunk is the entry of, never by the chunk's name: names come from file names,
 * and src/ui/engine.ts (needed to start) would be named `engine` too if the bundler gave it a chunk of its own.
 */
const HEAVY_MODULES = [
  /\/src\/features\/threads\/pdfDocument\.ts$/,
  /(?:^|\/)node_modules\/pdfjs-dist\//,
  /\/src\/features\/look\/engine\.ts$/,
  /\/node_modules\/@xterm\/xterm\//,
  /\/node_modules\/temml\//,
]
const isHeavyModule = (id: string) => HEAVY_MODULES.some((m) => m.test(id.replace(/\?.*$/, '')))

/** Files that are not chunks and that no start needs, by path in dist. */
const DENY_PATHS = [
  /\.bcmap$/,
  // the worried still is on the "You're offline" page, where nothing can be fetched any more: it stays
  /^brand\/mascot\/(?!talos-worried\.png$)/,
  /^brand\/mascot-pleased-512\.png$/,
  // read by the browser when the app is installed, never by the app (talos-icon-512.png is on the launch screen: it stays)
  /^brand\/[^/]+\/talos-icon-maskable-512\.png$/,
  // font subsets for other scripts: the browser fetches one only when such a letter is on screen, and falls back without it
  /^assets\/[a-z-]+-(?:latin-ext|(?:cyrillic|greek|vietnamese)(?:-ext)?)-wght-normal-[^/]+\.woff2$/,
]

/**
 * The built scripts and styles that stay out of the precache. A file that a precached script imports statically (or whose
 * styles it needs) is never one of them, whatever it is: without it that script fails to load offline.
 */
export function heavyFiles(bundle: Record<string, BuiltFile>): Set<string> {
  const heavy = new Set<string>()
  for (const [name, file] of Object.entries(bundle)) {
    const from = file.type === 'chunk' ? [file.facadeModuleId ?? ''] : (file.originalFileNames ?? [])
    if (from.some(isHeavyModule)) heavy.add(name)
  }
  const queue = Object.keys(bundle).filter((name) => !heavy.has(name))
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    const file = bundle[name]
    for (const needed of [...(file?.imports ?? []), ...(file?.viteMetadata?.importedCss ?? [])])
      if (heavy.delete(needed)) queue.push(needed)
  }
  return heavy
}

/**
 * The precache rule of one build: `plugin` reads the chunk graph as the bundle is written, `transform` (a workbox
 * manifestTransform, run after it) drops the denied entries. Without a graph it drops no script: a start must not break.
 */
export function precachePolicy() {
  let heavy = new Set<string>()
  let integrity: string | undefined
  const plugin: Plugin = {
    name: 'talos-precache-policy',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        heavy = heavyFiles(bundle as unknown as Record<string, BuiltFile>)
        // A deploy during installation must not cache another release's import map under this page's revision.
        const shell = bundle['index.html']
        if (shell?.type === 'asset') integrity = `sha256-${createHash('sha256').update(shell.source).digest('base64')}`
      },
    },
  }
  const isDenied = (url: string) => {
    const path = url.replace(/^\//, '')
    return heavy.has(path) || DENY_PATHS.some((p) => p.test(path))
  }
  const transform = (entries: Entry[]) => ({
    manifest: entries.filter((e) => !isDenied(e.url)).map((e) => (e.url === 'index.html' ? { ...e, integrity } : e)),
    warnings: [] as string[],
  })
  return { plugin, transform }
}
