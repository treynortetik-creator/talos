// Installs the browser panel's Chrome for Testing when there is none (docs/PROTOCOL.md, "The browser stream": `install` on
// `browser.open`, `browser.install`). Only the download is `@puppeteer/browsers`' (loaded when an install starts, asked NOT to
// unpack). Everything that decides whether the bytes are trusted is here, so none of it depends on what the library does with a
// file it finds in its cache:
//   1. any archive for this build already in the cache is removed before the download (lstat: a link is unlinked, never followed);
//   2. the library downloads, checking the hash as the bytes arrive;
//   3. we hash the file on disk ourselves and refuse a mismatch, before anything is unpacked;
//   4. unpacking is the system's own tool by its full path (`/usr/bin/ditto -x -k`) into a fresh staging folder under the
//      browsers folder, which is then renamed onto `<platform>-<build>` in one step, and the archive removed.
// Also here: one install at a time (a second ask joins it), progress at most twice a second, a stall limit (no bytes for three
// minutes, no cap on the whole) whose abandoned download is joined, not repeated, plain reasons, and the clearing of what a
// killed bridge left behind.
//
// The folder it writes is the one `findChromeForTesting` reads:
// `<cacheDir>/chrome/<platform>-<build>/chrome-mac-<arch>/Google Chrome for Testing.app/...`.

import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Clock } from '../clock.ts'
import type { Logger } from '../log.ts'
import { runTool } from '../supervisor/proc.ts'
import { CHROME_ARCHIVES, CHROME_BUILD, type ChromeArchive } from './chrome-build.ts'

/** The most often the owner is told of progress: two words a second. */
export const PROGRESS_GAP_MS = 500
/** A download that has had no bytes for this long is given up on. There is no limit on how long the whole takes. */
export const STALL_MS = 3 * 60_000
const UNPACK_MAX_MS = 15 * 60_000
const STAGE = '.talos-stage-'
const LIBRARY_STAGE = '.install-tmp-'

/** What the page is told when the browser is missing and can be installed. */
export const NOT_INSTALLED_ON_MAC = "The browser isn't installed on this Mac yet."

const sorry = (why: string, tail: string) => `Couldn't install the browser: ${why}.${tail}`
const NETWORK = sorry('the download did not finish', ' Check your internet connection and try again.')
const DAMAGED = sorry('the download was damaged', ' Try again.')
const DISK = sorry("there isn't enough free disk space", '')
const WRITE = sorry("Talos couldn't write its browser folder", '')
const UNPACK = sorry('the download could not be unpacked', ' Try again.')
const BROKEN = sorry('the browser was not unpacked properly', ' Try again.')
const NONE = sorry('this computer cannot install it', '')

/** A failure whose message is the whole sentence for the owner. Never carries a path or the raw error. */
export class InstallError extends Error {}

export type Download = (o: {
  buildId: string
  cacheDir: string
  platform: string
  expectedHash?: string
  /** Another download site (tests only). */
  baseUrl?: string
  onProgress(downloadedBytes: number, totalBytes: number): void
}) => Promise<{ archivePath: string }>

export type InstallerDeps = {
  clock: Clock
  log: Logger
  /** The Talos browsers folder (`<home>/Library/Application Support/Talos/browsers`). */
  cacheDir: string
  /** What to install on this computer, or null when it has no build to install. */
  target: ChromeArchive | { id: string; mb: number; sha256?: string } | null
  download?: Download
  /** Unpacks an archive into an empty folder; throws when it cannot. Default: `/usr/bin/ditto -x -k`. */
  unpack?(archivePath: string, intoDir: string): Promise<void>
  /** The browser's executable inside an install folder, or null. Default: the Mac app bundle's. */
  executable?(folder: string): Promise<string | null>
  /** Null when the installed browser is fine, else a short reason. */
  verify?(executablePath: string): Promise<string | null>
}

/** The build to install on this system: only a Mac has one. */
export function installTarget(platform: string, arch: string): ChromeArchive | null {
  if (platform !== 'darwin') return null
  return arch === 'arm64' ? CHROME_ARCHIVES.arm64 : arch === 'x64' ? CHROME_ARCHIVES.x64 : null
}

/** Where one build lives: `<cacheDir>/chrome/<platform>-<build>`. */
export function installFolder(cacheDir: string, platform: string, buildId: string): string {
  return join(cacheDir, 'chrome', `${platform}-${buildId}`)
}

/** The download only: `@puppeteer/browsers` is asked not to unpack, so it hands back the archive. Loaded on first use. */
export const puppeteerDownload: Download = async (o) => {
  const pb = await import('@puppeteer/browsers')
  const archivePath = await pb.install({
    browser: pb.Browser.CHROME,
    buildId: o.buildId,
    cacheDir: o.cacheDir,
    platform: o.platform as import('@puppeteer/browsers').BrowserPlatform,
    unpack: false,
    ...(o.expectedHash ? { expectedHash: o.expectedHash } : {}),
    ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
    downloadProgressCallback: o.onProgress,
    retry: 2,
  })
  return { archivePath }
}

/** The system's own unpacker, by its full path: nothing on PATH chooses what runs. */
export async function dittoUnpack(archivePath: string, intoDir: string): Promise<void> {
  const r = await runTool(['/usr/bin/ditto', '-x', '-k', archivePath, intoDir], {}, UNPACK_MAX_MS)
  if (!r.ok) throw new Error('ditto failed')
}

/** The Mac app's executable in an install folder (`chrome-mac-<arch>/Google Chrome for Testing.app/...`), or null. */
export async function macExecutable(folder: string): Promise<string | null> {
  try {
    for (const dir of await readdir(folder)) {
      const bin = join(folder, dir, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
      if (
        await access(bin).then(
          () => true,
          () => false,
        )
      )
        return bin
    }
  } catch {
    /* none */
  }
  return null
}

/** The installed browser is there and can be run. */
export async function verifyInstalled(executablePath: string): Promise<string | null> {
  try {
    if (!(await stat(executablePath)).isFile()) return BROKEN
    await access(executablePath, constants.X_OK)
    return null
  } catch {
    return BROKEN
  }
}

/** Removes one entry without following a link: a link is unlinked, a folder removed with what is in it. */
async function removeEntry(path: string): Promise<void> {
  const st = await lstat(path).catch(() => null)
  if (!st) return
  if (st.isDirectory()) await rm(path, { recursive: true, force: true })
  else await unlink(path)
}

const sha256Of = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(path)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')))
  })

/** The owner's sentence for what went wrong. The library wraps every error ("All providers failed for ..."), losing the cause's
 *  code, so it is the message text that is matched. Never the error's own text, which may hold a path or an address. */
export function explain(e: unknown): InstallError {
  if (e instanceof InstallError) return e
  const text = `${(e as Error)?.message ?? ''}`
  if (/Integrity check failed/i.test(text)) return new InstallError(DAMAGED)
  if (/ENOSPC|no space left/i.test(text)) return new InstallError(DISK)
  if (/EACCES|EPERM|EROFS/.test(text)) return new InstallError(WRITE)
  return new InstallError(NETWORK)
}

/** A download and when its last bytes came (on the fake clock in tests): one silent for STALL_MS is dead, never joined again. */
type Dl = { promise: Promise<string>; lastBytesAt: number }

export class BrowserInstaller {
  private running: Promise<void> | null = null
  /**
   * The download in flight, kept after a run gave up on it while bytes still come: the next run joins it instead of starting
   * another. One with no bytes for STALL_MS is dropped (the library sets no read timeout, so a dead socket may never settle).
   */
  private dl: Dl | null = null
  private arm: (() => void) | null = null
  private listeners = new Set<(pct: number) => void>()
  private pct = -1
  private at = Number.NEGATIVE_INFINITY

  constructor(private readonly d: InstallerDeps) {}

  /** About how many megabytes an install downloads, or null when this computer cannot install one. */
  get installableMb(): number | null {
    return this.d.target?.mb ?? null
  }
  get installing(): boolean {
    return this.running !== null
  }

  /** Hears the percent (a whole number, at most twice a second, only when it changed). One that joins late is told at once. */
  subscribe(fn: (pct: number) => void): () => void {
    this.listeners.add(fn)
    if (this.running && this.pct >= 0) fn(this.pct)
    return () => void this.listeners.delete(fn)
  }

  /** Installs the build, or joins the install already running. Rejects with an InstallError. */
  install(): Promise<void> {
    if (!this.d.target) return Promise.reject(new InstallError(NONE))
    if (this.running) return this.running
    const run = this.run(this.d.target).finally(() => {
      if (this.running === run) this.running = null
    })
    this.running = run
    return run
  }

  private tell(pct: number, first = false): void {
    const now = this.d.clock.now()
    if (pct === this.pct || (!first && now - this.at < PROGRESS_GAP_MS)) return
    this.pct = pct
    this.at = now
    for (const fn of [...this.listeners]) fn(pct)
  }

  /** Bytes arrived for the download in flight: the stall limit starts over, and the owner may be told. */
  private onBytes(done: number, total: number): void {
    this.arm?.()
    if (total > 0) this.tell(Math.max(0, Math.min(100, Math.floor((done * 100) / total))))
  }

  private startDownload(target: NonNullable<InstallerDeps['target']>): Dl {
    const dl: Dl = { lastBytesAt: this.d.clock.now() } as Dl
    dl.promise = (this.d.download ?? puppeteerDownload)({
      buildId: CHROME_BUILD,
      cacheDir: this.d.cacheDir,
      platform: target.id,
      ...('sha256' in target && target.sha256 ? { expectedHash: target.sha256 } : {}),
      // from a download that is no longer the one in flight, nothing is heard
      onProgress: (done, total) => {
        dl.lastBytesAt = this.d.clock.now()
        if (this.dl === dl) this.onBytes(done, total)
      },
    }).then(
      (r) => {
        if (this.dl === dl) this.dl = null
        return r.archivePath
      },
      (e) => {
        if (this.dl === dl) this.dl = null
        throw e
      },
    )
    // a download given up on may still end badly later: that is nobody's to hear unless a run has joined it
    dl.promise.catch(() => {})
    this.dl = dl
    return dl
  }

  /** The archive of the download in flight (started now if none), failing when no bytes come for STALL_MS. */
  private async fetch(target: NonNullable<InstallerDeps['target']>): Promise<string> {
    const dl = this.dl ?? this.startDownload(target)
    const { clock } = this.d
    let timer: unknown = null
    const stalled = new Promise<never>((_, reject) => {
      this.arm = () => {
        clock.clearTimeout(timer)
        timer = clock.setTimeout(() => reject(new InstallError(NETWORK)), STALL_MS)
      }
    })
    this.arm?.()
    try {
      return await Promise.race([dl.promise, stalled])
    } finally {
      clock.clearTimeout(timer)
      this.arm = null
    }
  }

  /** A download that has had no bytes for STALL_MS is not joined again: the next run starts a fresh one. */
  private dropDead(): void {
    if (this.dl && this.d.clock.now() - this.dl.lastBytesAt >= STALL_MS) this.dl = null
  }

  /**
   * What a killed bridge left: the library's and our own staging folders are removed. An archive of this build is kept only
   * when it is a plain file whose bytes hash to the pinned value (a download that finished after its run gave up), and its path
   * is returned so it is not fetched again; anything else by that name is removed (a link is unlinked, never followed).
   */
  private async clear(root: string, sha256: string | undefined): Promise<string | null> {
    let kept: string | null = null
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const path = join(root, name)
      if (name.startsWith(`${CHROME_BUILD}-`) && name.endsWith('.zip')) {
        const st = await lstat(path).catch(() => null)
        if (!kept && sha256 && st?.isFile() && (await sha256Of(path).catch(() => '')) === sha256.toLowerCase()) {
          kept = path
          continue
        }
        await removeEntry(path).catch(() => {})
      } else if (name.startsWith(LIBRARY_STAGE) || name.startsWith(STAGE)) await removeEntry(path).catch(() => {})
    }
    return kept
  }

  private async run(target: NonNullable<InstallerDeps['target']>): Promise<void> {
    const { cacheDir, log } = this.d
    const root = join(cacheDir, 'chrome')
    const folder = installFolder(cacheDir, target.id, CHROME_BUILD)
    const exe = this.d.executable ?? macExecutable
    this.pct = -1
    this.at = Number.NEGATIVE_INFINITY
    this.tell(0, true)
    let staging: string | null = null
    let archive: string | null = null
    try {
      const sha = 'sha256' in target && target.sha256 ? target.sha256 : undefined
      this.dropDead()
      // not while a download is in flight: its staging folder is in there
      const cached = this.dl ? null : await this.clear(root, sha)
      if (!(await exe(folder))) await removeEntry(folder)
      if (!(await exe(folder))) {
        const zip = cached ?? (await this.fetch(target))
        archive = zip
        if (dirname(zip) !== root || !(await lstat(zip)).isFile()) throw new InstallError(DAMAGED)
        // the hash of the bytes on disk, whatever the library did or did not check
        if ('sha256' in target && target.sha256 && (await sha256Of(zip)) !== target.sha256.toLowerCase()) {
          await removeEntry(zip)
          throw new InstallError(DAMAGED)
        }
        this.tell(100, true)
        await mkdir(root, { recursive: true })
        staging = await mkdtemp(join(root, STAGE))
        const extracted = join(staging, 'extracted')
        await mkdir(extracted)
        await (this.d.unpack ?? dittoUnpack)(zip, extracted).catch(() => {
          throw new InstallError(UNPACK)
        })
        await rename(extracted, folder)
        await removeEntry(zip)
      }
      const bin = await exe(folder)
      const bad = bin ? await (this.d.verify ?? verifyInstalled)(bin) : BROKEN
      if (bad) throw new InstallError(bad)
      this.tell(100, true)
      log.info('the browser was installed', { build: CHROME_BUILD })
    } catch (e) {
      const err = explain(e)
      log.warn('the browser could not be installed', { build: CHROME_BUILD })
      await removeEntry(folder).catch(() => log.warn('the half-installed browser could not be removed'))
      if (archive && dirname(archive) === root) await removeEntry(archive).catch(() => {})
      throw err
    } finally {
      if (staging) await removeEntry(staging).catch(() => {})
    }
  }
}
