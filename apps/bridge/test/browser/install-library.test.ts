// The real @puppeteer/browsers against a local HTTP server (no outside network): what its download hands back and what its
// errors look like, which the installer's wording and hash check rely on.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { CHROME_BUILD } from '../../src/browser/chrome-build.ts'
import { explain, puppeteerDownload } from '../../src/browser/install.ts'

const GOOD = Buffer.from('good archive bytes')
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
let serving: Buffer = GOOD
let server: ReturnType<typeof Bun.serve>
let hits = 0
const dirs: string[] = []
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => {
      hits++
      return new Response(new Uint8Array(serving), { headers: { 'content-length': String(serving.length) } })
    },
  })
})
afterAll(() => {
  server.stop(true)
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-install-lib-'))
  dirs.push(d)
  return d
}
const base = () => `http://127.0.0.1:${server.port}`
const zipName = `${CHROME_BUILD}-chrome-linux64.zip`

describe('the real library, download only', () => {
  test(
    'hands back the archive it downloaded, unpacked into nothing, with progress',
    async () => {
      serving = GOOD
      const cacheDir = dir()
      const seen: Array<[number, number]> = []
      const got = await puppeteerDownload({
        buildId: CHROME_BUILD,
        cacheDir,
        platform: 'linux',
        expectedHash: sha(GOOD),
        baseUrl: base(),
        onProgress: (d, total) => void seen.push([d, total]),
      })
      expect(got.archivePath).toBe(join(cacheDir, 'chrome', zipName))
      expect(readFileSync(got.archivePath)).toEqual(GOOD)
      expect(existsSync(join(cacheDir, 'chrome', `linux-${CHROME_BUILD}`))).toBe(false)
      expect(seen.at(-1)).toEqual([GOOD.length, GOOD.length])
    },
    t(30_000),
  )

  test(
    "wrong bytes: its wrapped error text is what the installer's words are matched on, and none is left cached",
    async () => {
      serving = Buffer.from('wrong bytes')
      const cacheDir = dir()
      const e = (await puppeteerDownload({
        buildId: CHROME_BUILD,
        cacheDir,
        platform: 'linux',
        expectedHash: sha(GOOD),
        baseUrl: base(),
        onProgress: () => {},
      }).catch((err) => err)) as Error & { code?: string }
      expect(e.message).toMatch(/^All providers failed for chrome /)
      expect(e.message).toContain('Integrity check failed')
      // the wrapper has no code of its own: the words cannot rest on it
      expect(e.code).toBeUndefined()
      expect(explain(e).message).toBe("Couldn't install the browser: the download was damaged. Try again.")
      expect(existsSync(join(cacheDir, 'chrome', zipName))).toBe(false)
    },
    t(30_000),
  )

  test(
    'an archive already in its cache is returned unchecked: why the installer clears the cache and hashes the file itself',
    async () => {
      const cacheDir = dir()
      mkdirSync(join(cacheDir, 'chrome'), { recursive: true })
      writeFileSync(join(cacheDir, 'chrome', zipName), 'planted')
      const before = hits
      const got = await puppeteerDownload({
        buildId: CHROME_BUILD,
        cacheDir,
        platform: 'linux',
        expectedHash: sha(GOOD),
        baseUrl: base(),
        onProgress: () => {},
      })
      expect(readFileSync(got.archivePath, 'utf8')).toBe('planted')
      expect(hits).toBe(before)
    },
    t(30_000),
  )
})
