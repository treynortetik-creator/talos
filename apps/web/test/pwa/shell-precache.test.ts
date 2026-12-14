// @vitest-environment node
// What the service worker precaches, read from a REAL build: dist/sw.js carries the injected precache manifest.
// Offline start needs every route chunk, not only what index.html links; only the heavy lazy chunks stay out.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isDenied, precacheFilter } from '../../vite.shell.ts'

const WEB = join(import.meta.dirname, '..', '..')
// Written out here on purpose (not imported): this is the contract, and a change to the code's list must change it too.
const DENIED_CHUNK = /^assets\/(?:engine|pdfDocument|xterm|temml)-[^/]+$/
const DENIED_OTHER = /\.bcmap$|^brand\/mascot\//

let dist = ''
let precached = new Set<string>()

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(join(dir, d.name)) : [relative(dist, join(dir, d.name))],
  )
}

beforeAll(() => {
  dist = mkdtempSync(join(tmpdir(), 'talos-web-dist-'))
  execFileSync('nice', ['-n', '15', 'npx', 'vite', 'build', '--outDir', dist, '--emptyOutDir'], {
    cwd: WEB,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  })
  // injectManifest writes the entries as double-quoted JSON strings or {url:"..."}; the worker's own code uses backticks.
  const sw = readFileSync(join(dist, 'sw.js'), 'utf8')
  precached = new Set(
    [...sw.matchAll(/"([\w@./-]+\.(?:js|css|html|png|svg|ico|woff2|webmanifest))"/g)].map((m) => m[1] as string),
  )
}, 600_000)

afterAll(() => {
  if (dist) rmSync(dist, { recursive: true, force: true })
})

describe('service worker precache, from a real build', () => {
  it('holds the shell page and manifest', () => {
    expect(precached.has('index.html')).toBe(true)
    expect(precached.has('manifest.webmanifest')).toBe(true)
  })
  it('holds every built .js and .css that is not on the deny-list (route chunks included)', () => {
    const wanted = walk(dist).filter(
      (f) => /\.(?:js|css)$/.test(f) && f !== 'sw.js' && !DENIED_CHUNK.test(f) && !DENIED_OTHER.test(f),
    )
    expect(wanted.length).toBeGreaterThan(50)
    expect(wanted.filter((f) => !precached.has(f))).toEqual([])
    // the chunks the app needs to start, by name
    for (const name of ['home', 'ThreadList', 'WelcomeScreen', 'inbox', 'CardView', 'share', 'SettingsScreen'])
      expect(
        wanted.some((f) => f.startsWith(`assets/${name}-`)),
        `${name} chunk exists in the build`,
      ).toBe(true)
  })
  it('holds none of the deny-listed chunks, bcmaps or mascot media', () => {
    const built = walk(dist)
    for (const name of ['engine', 'pdfDocument', 'xterm', 'temml'])
      expect(
        built.some((f) => f.startsWith(`assets/${name}-`)),
        `${name} chunk exists in the build`,
      ).toBe(true)
    expect([...precached].filter((f) => DENIED_CHUNK.test(f) || DENIED_OTHER.test(f))).toEqual([])
  })
})

describe('precacheFilter', () => {
  const e = (url: string) => ({ url, size: 1, revision: null as string | null })
  it('matches deny-list chunks by name, whatever the hash', () => {
    expect(isDenied('assets/engine-AbC-_9.js')).toBe(true)
    expect(isDenied('/assets/xterm-0.css')).toBe(true)
    expect(isDenied('assets/78-EUC-H-x.bcmap')).toBe(true)
    expect(isDenied('brand/mascot/talos-beaming.png')).toBe(true)
    expect(isDenied('assets/engineRoom-x.js')).toBe(false)
    expect(isDenied('assets/home-x.js')).toBe(false)
    expect(isDenied('brand/talos/favicon.ico')).toBe(false)
  })
  it('keeps everything else', () => {
    const { manifest } = precacheFilter()([e('index.html'), e('assets/home-1.js'), e('assets/pdfDocument-2.js')])
    expect(manifest.map((x) => x.url)).toEqual(['index.html', 'assets/home-1.js'])
  })
})
