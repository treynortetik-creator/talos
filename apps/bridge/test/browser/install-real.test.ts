// A REAL download of the pinned Chrome for Testing, through the installer as the bridge uses it (@puppeteer/browsers under Bun,
// the system `unzip` for the archive). Skipped unless TALOS_TEST_INSTALL_REAL=1: it fetches about 200 MB. On a Mac it installs the
// build with the hash pinned in chrome-build.ts, so it proves the hash too; on Linux it installs the Linux build (no pinned hash)
// to show the package works under Bun. The cache folder is made under TMPDIR and removed afterwards; nothing of the owner's is read.
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { CHROME_BUILD } from '../../src/browser/chrome-build.ts'
import { findChromeForTesting } from '../../src/browser/find-chrome.ts'
import { BrowserInstaller, installFolder, installTarget } from '../../src/browser/install.ts'
import { realClock } from '../../src/clock.ts'
import { createLogger } from '../../src/log.ts'
import { runTool } from '../../src/supervisor/proc.ts'

setDefaultTimeout(t(900_000))
const on = process.env.TALOS_TEST_INSTALL_REAL === '1'
if (!on) console.log('install-real: skipped, set TALOS_TEST_INSTALL_REAL=1 to download the browser (about 200 MB)')

// skip: downloads about 200 MB, only when asked for
describe.skipIf(!on)('a real install', () => {
  const home = on ? mkdtempSync(join(tmpdir(), 'talos-install-real-')) : ''
  afterAll(() => rmSync(home, { recursive: true, force: true }))

  test('downloads, unpacks and checks the pinned build; progress rises; the browser is where the bridge looks', async () => {
    const mac = installTarget(process.platform, process.arch)
    if (!mac && !(process.platform === 'linux' && process.arch === 'x64')) return
    const cacheDir = join(home, 'Library', 'Application Support', 'Talos', 'browsers')
    const installer = new BrowserInstaller({
      clock: realClock,
      log: createLogger(null, 'error', () => {}),
      cacheDir,
      target: mac ?? { id: 'linux', mb: 0 },
      // off a Mac the system has no ditto: the archive is opened with unzip, and the browser is the Linux one
      ...(mac
        ? {}
        : {
            unpack: async (zip: string, dir: string) => {
              const r = await runTool(['/usr/bin/unzip', '-q', '-o', zip, '-d', dir], {}, 600_000)
              if (!r.ok) throw new Error('unzip failed')
            },
            executable: async (folder: string) => {
              const bin = join(folder, 'chrome-linux64', 'chrome')
              return existsSync(bin) ? bin : null
            },
          }),
    })
    const heard: number[] = []
    installer.subscribe((p) => heard.push(p))
    await installer.install()
    expect(heard[0]).toBe(0)
    expect([...heard].sort((a, b) => a - b)).toEqual(heard)
    expect(heard.every((p) => p >= 0 && p <= 100)).toBe(true)
    const folder = installFolder(cacheDir, mac?.id ?? 'linux', CHROME_BUILD)
    expect(existsSync(folder)).toBe(true)
    if (mac) expect(findChromeForTesting(home)).not.toBeNull()
    // a second install finds it there and goes no further
    await installer.install()
    console.log(`install-real: ${heard.length} progress words, last ${heard.at(-1)}`)
  })
})
