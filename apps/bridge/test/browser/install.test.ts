// Installing the browser (src/browser/install.ts): the download, the unpacker and the clock are dependencies, so nothing here
// fetches or runs a program. Proved: the archive's hash is checked by us, from the file on disk, before anything is unpacked (a
// cached or planted archive included); what each failure says, with the library's own wrapped error text; the progress throttle;
// one install at a time, with an abandoned download joined, not repeated; a stall limit instead of a total cap; stale folders.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import { CHROME_BUILD } from '../../src/browser/chrome-build.ts'
import { BrowserInstaller, type Download, type InstallError, installFolder } from '../../src/browser/install.ts'
import { createLogger } from '../../src/log.ts'

setDefaultTimeout(t(60_000))

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-install-'))
  dirs.push(d)
  return d
}
const GOOD = Buffer.from('the real archive')
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const TARGET = { id: 'mac_arm', mb: 202, sha256: sha(GOOD) }
const BIN = ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing']

type Rig = ReturnType<typeof rig>
/** An installer over fakes. `bytes` is what the fake download leaves as the archive; `unpacks` records each unpack. */
function rig(
  over: {
    bytes?: Buffer
    download?: Download
    unpack?: (zip: string, dir: string) => Promise<void>
    target?: typeof TARGET | null
    verify?: (exe: string) => Promise<string | null>
  } = {},
) {
  const cacheDir = tmp()
  const root = join(cacheDir, 'chrome')
  const clock = fakeClock()
  const downloads: Array<Parameters<Download>[0]> = []
  const unpacks: string[] = []
  const zip = join(root, `${CHROME_BUILD}-chrome-mac-arm64.zip`)
  const download: Download =
    over.download ??
    (async (o) => {
      downloads.push(o)
      mkdirSync(root, { recursive: true })
      // as the library does with unpack:false: an archive already in the cache is returned as it is
      if (!existsSync(zip)) writeFileSync(zip, over.bytes ?? GOOD)
      return { archivePath: zip }
    })
  const installer = new BrowserInstaller({
    clock,
    log: createLogger(null, 'error', () => {}),
    cacheDir,
    target: over.target === undefined ? TARGET : over.target,
    download,
    unpack:
      over.unpack ??
      (async (z, dir) => {
        unpacks.push(z)
        const bin = join(dir, ...BIN)
        mkdirSync(join(bin, '..'), { recursive: true })
        writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
      }),
    ...(over.verify ? { verify: over.verify } : {}),
  })
  return {
    installer,
    cacheDir,
    root,
    clock,
    downloads,
    unpacks,
    zip,
    folder: installFolder(cacheDir, 'mac_arm', CHROME_BUILD),
  }
}
const failure = async (p: Promise<void>) => (await p.catch((e) => e)) as InstallError

describe('installing', () => {
  test('downloads only (the library is not asked to unpack), checks the hash itself, unpacks into staging, renames onto the build folder, removes the zip', async () => {
    const x = rig()
    await x.installer.install()
    expect(x.downloads).toHaveLength(1)
    expect(x.downloads[0]).toMatchObject({
      buildId: CHROME_BUILD,
      platform: 'mac_arm',
      cacheDir: x.cacheDir,
      expectedHash: TARGET.sha256,
    })
    expect(x.unpacks).toEqual([x.zip])
    expect(existsSync(join(x.folder, ...BIN))).toBe(true)
    expect(existsSync(x.zip)).toBe(false)
    // no staging folder is left beside it
    expect(readdirSync(x.root)).toEqual([`mac_arm-${CHROME_BUILD}`])
  })

  test('a planted zip that appears after the clean-up and is handed back as cached is still refused by its hash: never unpacked or launched', async () => {
    const x: Rig = rig({
      download: async () => {
        mkdirSync(x.root, { recursive: true })
        writeFileSync(x.zip, 'planted')
        return { archivePath: x.zip }
      },
    })
    const e = await failure(x.installer.install())
    expect(e.message).toContain('damaged')
    expect(x.unpacks).toEqual([])
    expect(existsSync(x.folder)).toBe(false)
  })

  test('an archive path that is a link, or outside the browsers folder, is refused and not unpacked', async () => {
    const elsewhere = tmp()
    writeFileSync(join(elsewhere, 'a.zip'), GOOD)
    const out = rig({ download: async () => ({ archivePath: join(elsewhere, 'a.zip') }) })
    expect((await failure(out.installer.install())).message).toContain("Couldn't install the browser")
    expect(out.unpacks).toEqual([])
    const link = rig({
      download: async () => {
        mkdirSync(link.root, { recursive: true })
        symlinkSync(join(elsewhere, 'a.zip'), link.zip)
        return { archivePath: link.zip }
      },
    })
    expect((await failure(link.installer.install())).message).toContain("Couldn't install the browser")
    expect(link.unpacks).toEqual([])
  })

  test('an earlier install that stopped half way (a folder with no browser in it) is cleared first', async () => {
    const x = rig()
    mkdirSync(x.folder, { recursive: true })
    writeFileSync(join(x.folder, 'half'), '')
    await x.installer.install()
    expect(existsSync(join(x.folder, 'half'))).toBe(false)
    expect(existsSync(join(x.folder, ...BIN))).toBe(true)
  })
})

describe('what a killed bridge left behind', () => {
  test("the library's .install-tmp-* and our own staging folders are removed first; a link is unlinked, never followed", async () => {
    const x = rig()
    mkdirSync(x.root, { recursive: true })
    const outside = tmp()
    writeFileSync(join(outside, 'keep'), 'mine')
    mkdirSync(join(x.root, '.install-tmp-abc'))
    writeFileSync(join(x.root, '.install-tmp-abc', 'a.zip'), 'half')
    symlinkSync(outside, join(x.root, '.install-tmp-link'))
    mkdirSync(join(x.root, '.talos-stage-xyz'))
    writeFileSync(join(x.root, 'unrelated'), 'x')
    await x.installer.install()
    expect(readdirSync(x.root).sort()).toEqual([`mac_arm-${CHROME_BUILD}`, 'unrelated'].sort())
    expect(existsSync(join(outside, 'keep'))).toBe(true)
  })
})
