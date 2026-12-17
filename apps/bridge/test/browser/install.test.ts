// Installing the browser (src/browser/install.ts): the download, the unpacker and the clock are dependencies, so nothing here
// fetches or runs a program. Proved: the archive's hash is checked by us, from the file on disk, before anything is unpacked (a
// cached or planted archive included); what each failure says, with the library's own wrapped error text; the progress throttle;
// one install at a time, with an abandoned download joined, not repeated; a stall limit instead of a total cap; stale folders.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { CHROME_BUILD } from '../../src/browser/chrome-build.ts'
import {
  BrowserInstaller,
  type Download,
  InstallError,
  installFolder,
  installTarget,
  PROGRESS_GAP_MS,
  STALL_MS,
  verifyInstalled,
} from '../../src/browser/install.ts'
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

/** The library's own error text when every provider failed: it hides the cause's code, so words are matched on this. */
const wrapped = (why: string) =>
  `All providers failed for chrome ${CHROME_BUILD}:\n  - Default: ${why}\n  URL:      https://storage.googleapis.com/x.zip`
const INTEGRITY = wrapped('Integrity check failed for downloaded browser archive.\n  Expected: aaa\n  Actual:   bbb')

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

describe('what can be installed', () => {
  test('only a Mac has a build to install, with its size and archive hash', () => {
    expect(installTarget('darwin', 'arm64')).toMatchObject({ id: 'mac_arm' })
    expect(installTarget('darwin', 'x64')).toMatchObject({ id: 'mac' })
    expect(installTarget('linux', 'x64')).toBeNull()
    expect(installTarget('win32', 'x64')).toBeNull()
    expect(installTarget('darwin', 'arm64')?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(installTarget('darwin', 'x64')?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })
  test('the installer says how many megabytes, or null when it cannot install here, and then downloads nothing', async () => {
    expect(rig().installer.installableMb).toBe(202)
    const none = rig({ target: null })
    expect(none.installer.installableMb).toBeNull()
    await expect(none.installer.install()).rejects.toBeInstanceOf(InstallError)
    expect(none.downloads).toEqual([])
  })
})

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

  test('an archive whose bytes are not the pinned ones is never unpacked, and is removed', async () => {
    const x = rig({ bytes: Buffer.from('not the archive') })
    const e = await failure(x.installer.install())
    expect(e.message).toBe("Couldn't install the browser: the download was damaged. Try again.")
    expect(x.unpacks).toEqual([])
    expect(existsSync(x.zip)).toBe(false)
    expect(existsSync(x.folder)).toBe(false)
  })

  test('a zip planted in the cache is removed before the download, so it is neither trusted nor unpacked', async () => {
    const x = rig()
    mkdirSync(x.root, { recursive: true })
    writeFileSync(x.zip, 'planted')
    await x.installer.install()
    // the fake download wrote its own bytes only because the planted file was gone first
    expect(x.unpacks).toEqual([x.zip])
    expect(existsSync(x.zip)).toBe(false)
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

  test('an unpacker that fails leaves nothing behind and says it could not be unpacked', async () => {
    const x = rig({
      unpack: async (_z, dir) => {
        writeFileSync(join(dir, 'half'), '')
        throw new Error('ditto: exit 1 /home/alex/x')
      },
    })
    const e = await failure(x.installer.install())
    expect(e.message).toBe("Couldn't install the browser: the download could not be unpacked. Try again.")
    expect(e.message).not.toContain('/home')
    expect(readdirSync(x.root)).toEqual([])
  })

  test('a finished install that fails its check is removed by its computed folder', async () => {
    const x = rig({ verify: async () => 'the browser was not unpacked properly' })
    const e = await failure(x.installer.install())
    expect(e.message).toContain('not unpacked properly')
    expect(existsSync(x.folder)).toBe(false)
  })

  test('verifyInstalled passes a runnable file and refuses a missing one or one that cannot run', async () => {
    const d = tmp()
    writeFileSync(join(d, 'ok'), '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(join(d, 'flat'), 'x', { mode: 0o644 })
    expect(await verifyInstalled(join(d, 'ok'))).toBeNull()
    expect(await verifyInstalled(join(d, 'flat'))).toContain('browser')
    expect(await verifyInstalled(join(d, 'none'))).toContain('browser')
  })

  test('an earlier install that stopped half way (a folder with no browser in it) is cleared first', async () => {
    const x = rig()
    mkdirSync(x.folder, { recursive: true })
    writeFileSync(join(x.folder, 'half'), '')
    await x.installer.install()
    expect(existsSync(join(x.folder, 'half'))).toBe(false)
    expect(existsSync(join(x.folder, ...BIN))).toBe(true)
  })

  test('a finished install already there is used as it is: no download', async () => {
    const x = rig()
    const bin = join(x.folder, ...BIN)
    mkdirSync(join(bin, '..'), { recursive: true })
    writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
    await x.installer.install()
    expect(x.downloads).toEqual([])
  })
})

describe('what a failure says', () => {
  const says = async (err: Error) =>
    (await failure(rig({ download: async () => Promise.reject(err) }).installer.install())).message
  test("the library's wrapped integrity text is a damaged download, without the network advice", async () => {
    const m = await says(new Error(INTEGRITY))
    expect(m).toBe("Couldn't install the browser: the download was damaged. Try again.")
    expect(m).not.toContain('internet')
  })
  test('a full disk, a folder that cannot be written, and anything else each get a fitting sentence', async () => {
    expect(await says(new Error(wrapped('ENOSPC: no space left on device, write')))).toBe(
      "Couldn't install the browser: there isn't enough free disk space.",
    )
    expect(await says(new Error(wrapped('write failed: no space left on device')))).toContain('free disk space')
    for (const code of ['EACCES', 'EPERM', 'EROFS'])
      expect(await says(new Error(wrapped(`${code}: operation not permitted, mkdir '/x'`)))).toBe(
        "Couldn't install the browser: Talos couldn't write its browser folder.",
      )
    const net = await says(new Error(wrapped('getaddrinfo ENOTFOUND storage.googleapis.com')))
    expect(net).toBe(
      "Couldn't install the browser: the download did not finish. Check your internet connection and try again.",
    )
    expect(net).not.toContain('googleapis')
  })
})

describe('one install at a time', () => {
  /** A download the test ends itself. */
  function held() {
    const h = {
      calls: 0,
      progress: (_d: number, _t: number) => {},
      finish: (_zip: string) => {},
      fail: (_e: Error) => {},
      download: ((o) =>
        new Promise((resolve, reject) => {
          h.calls++
          h.progress = o.onProgress
          h.fail = reject
          h.finish = (zip) => {
            mkdirSync(join(o.cacheDir, 'chrome'), { recursive: true })
            writeFileSync(zip, GOOD)
            resolve({ archivePath: zip })
          }
        })) as Download,
    }
    return h
  }
  const begun = (h: { calls: number }, n = 1) => waitFor(() => h.calls === n, t(3000), 'the download to start')

  test('a second install while one runs joins it: one download, both resolve, both hear the progress, a late one is told where it is', async () => {
    const h = held()
    const x = rig({ download: h.download })
    const a: number[] = []
    const b: number[] = []
    x.installer.subscribe((p) => a.push(p))
    const one = x.installer.install()
    await begun(h)
    h.progress(10, 100)
    x.installer.subscribe((p) => b.push(p))
    const two = x.installer.install()
    expect(two).toBe(one)
    expect(b).toEqual([0])
    x.clock.advance(PROGRESS_GAP_MS)
    h.progress(50, 100)
    h.finish(x.zip)
    await Promise.all([one, two])
    expect(h.calls).toBe(1)
    expect(a).toEqual([0, 50, 100])
    expect(b).toEqual([0, 50, 100])
    expect(x.installer.installing).toBe(false)
  })

  test('an unsubscribed listener hears nothing more', async () => {
    const h = held()
    const x = rig({ download: h.download })
    const heard: number[] = []
    const off = x.installer.subscribe((p) => heard.push(p))
    const run = x.installer.install()
    await begun(h)
    off()
    x.clock.advance(PROGRESS_GAP_MS)
    h.progress(70, 100)
    h.finish(x.zip)
    await run
    expect(heard).toEqual([0])
  })
})

describe('progress is throttled', () => {
  test('at most one word per gap on the fake clock, only when the percent changed, held at 100, none for an unknown total', async () => {
    const h = { calls: 0, progress: (_d: number, _t: number) => {}, finish: () => {} }
    const x = rig({
      download: (o) =>
        new Promise((resolve) => {
          h.calls++
          h.progress = o.onProgress
          h.finish = () => {
            mkdirSync(join(o.cacheDir, 'chrome'), { recursive: true })
            writeFileSync(x.zip, GOOD)
            resolve({ archivePath: x.zip })
          }
        }),
    })
    const heard: number[] = []
    x.installer.subscribe((p) => heard.push(p))
    const run = x.installer.install()
    await waitFor(() => h.calls === 1, t(3000), 'start')
    expect(heard).toEqual([0])
    for (let i = 1; i <= 50; i++) h.progress(i, 1000)
    expect(heard).toEqual([0])
    x.clock.advance(PROGRESS_GAP_MS - 1)
    h.progress(60, 1000)
    expect(heard).toEqual([0])
    x.clock.advance(1)
    h.progress(70, 1000)
    expect(heard).toEqual([0, 7])
    x.clock.advance(PROGRESS_GAP_MS)
    h.progress(70, 1000)
    h.progress(71, 1000)
    expect(heard).toEqual([0, 7])
    x.clock.advance(PROGRESS_GAP_MS)
    h.progress(1500, 1000)
    expect(heard.at(-1)).toBe(100)
    x.clock.advance(PROGRESS_GAP_MS)
    h.progress(5, 0)
    const words = heard.length
    h.finish()
    await run
    expect(heard.length).toBe(words)
    expect(heard.every((p) => Number.isInteger(p) && p >= 0 && p <= 100)).toBe(true)
  })
  test('the gap is half a second: two words a second at most', () => {
    expect(PROGRESS_GAP_MS).toBe(500)
  })
})

describe('a stalled download', () => {
  function stuck() {
    const h = {
      calls: 0,
      progress: (_d: number, _t: number) => {},
      finish: () => {},
      download: ((o) =>
        new Promise((resolve) => {
          h.calls++
          h.progress = o.onProgress
          h.finish = () => {
            mkdirSync(join(o.cacheDir, 'chrome'), { recursive: true })
            const zip = join(o.cacheDir, 'chrome', `${CHROME_BUILD}-chrome-mac-arm64.zip`)
            writeFileSync(zip, GOOD)
            resolve({ archivePath: zip })
          }
        })) as Download,
    }
    return h
  }
  test('fails after three minutes with no bytes, in plain words; bytes keep it alive however long the whole takes', async () => {
    const h = stuck()
    const x = rig({ download: h.download })
    const run = x.installer.install()
    await waitFor(() => h.calls === 1, t(3000), 'start')
    // bytes every two minutes for an hour: never three minutes quiet
    for (let i = 0; i < 30; i++) {
      x.clock.jump(2 * 60_000)
      h.progress(i + 1, 1000)
    }
    await Bun.sleep(t(20)) // timing-ok: lets a wrongly fired stall settle before it is looked for
    expect(x.installer.installing).toBe(true)
    x.clock.jump(STALL_MS)
    const e = await failure(run)
    expect(e.message).toContain("Couldn't install the browser: the download did not finish.")
    expect(x.installer.installing).toBe(false)
  })

  test('an abandoned download whose bytes came back is not repeated: a new install joins it, and its progress counts again', async () => {
    const h = stuck()
    const x = rig({ download: h.download })
    const first = x.installer.install()
    await waitFor(() => h.calls === 1, t(3000), 'start')
    x.clock.jump(STALL_MS)
    await failure(first)
    // bytes come again after the run gave up: the download is alive, so it is joined
    x.clock.jump(60_000)
    h.progress(10, 100)
    const heard: number[] = []
    x.installer.subscribe((p) => heard.push(p))
    const again = x.installer.install()
    expect(h.calls).toBe(1)
    await Bun.sleep(t(20)) // timing-ok: lets the new run reach its wait on the download
    x.clock.advance(PROGRESS_GAP_MS)
    h.progress(40, 100)
    h.finish()
    await again
    expect(h.calls).toBe(1)
    expect(heard).toContain(40)
    expect(existsSync(join(x.folder, ...BIN))).toBe(true)
  })

  test('a download that stays silent is dead: the next install starts a fresh one instead of joining it forever', async () => {
    const h = stuck()
    const x = rig({ download: h.download })
    const first = x.installer.install()
    await waitFor(() => h.calls === 1, t(3000), 'start')
    x.clock.jump(STALL_MS)
    await failure(first)
    const again = x.installer.install()
    await waitFor(() => h.calls === 2, t(3000), 'a second download')
    h.finish()
    await again
    expect(existsSync(join(x.folder, ...BIN))).toBe(true)
  })

  test('progress from a download that is no longer the current one is dropped', async () => {
    const h = stuck()
    const x = rig({ download: h.download })
    const run = x.installer.install()
    await waitFor(() => h.calls === 1, t(3000), 'start')
    const late = h.progress
    h.finish()
    await run
    const heard: number[] = []
    x.installer.subscribe((p) => heard.push(p))
    x.clock.advance(PROGRESS_GAP_MS)
    late(90, 100)
    expect(heard).toEqual([])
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
  test('a finished archive with the pinned bytes (a download that completed after its run gave up) is used, not fetched again', async () => {
    const x = rig()
    mkdirSync(x.root, { recursive: true })
    writeFileSync(x.zip, GOOD)
    await x.installer.install()
    expect(x.downloads).toEqual([])
    expect(x.unpacks).toEqual([x.zip])
    expect(existsSync(join(x.folder, ...BIN))).toBe(true)
  })
  test('a cached archive for the build that is a link is unlinked, never followed', async () => {
    const x = rig()
    mkdirSync(x.root, { recursive: true })
    const outside = tmp()
    writeFileSync(join(outside, 'keep'), 'mine')
    symlinkSync(outside, x.zip)
    await x.installer.install()
    expect(existsSync(join(outside, 'keep'))).toBe(true)
  })
})
