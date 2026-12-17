// Opening a view when the browser is not installed (src/browser/view.ts with the installer of install.ts): the page is told the
// browser is installable (with a size), `install: true` installs it and then opens, progress is a frame of its own, a failure
// can be tried again, and a Mac that cannot install says nothing of it. The download is a stand-in; nothing is fetched.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Frame, parseFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { BrowserInstaller, type Download } from '../../src/browser/install.ts'
import { BROWSER_ANSWER_MS } from '../../src/browser/view.ts'
import { createLogger } from '../../src/log.ts'
import { fakeJpeg } from './fake-cdp.ts'
import { type Raw, rig, until, vid } from './rig.ts'

setDefaultTimeout(t(60_000))

const dirs: string[] = []
let r: ReturnType<typeof rig>
afterEach(async () => {
  await r?.stop()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const NOT_INSTALLED = "The browser isn't installed on this Mac yet."
const SORRY = "Couldn't install the browser: the download did not finish. Check your internet connection and try again."
/** The offer frames of a view: browser.install carrying installable_mb (the hint that rides ahead of the close). */
const offers = (id: string) => r.of('browser.install', id).filter((f) => 'installable_mb' in f)
/** The frames of a view that end it, in order: any offer, then the close. */
const ending = (id: string) =>
  r.sent.filter((f: Raw) => f.view_id === id && (f.type === 'browser.closed' || 'installable_mb' in f))

const GOOD = Buffer.from('the real archive')

/** A download the test ends itself: `finish()` leaves the archive, `fail(e)` ends it badly. */
function held() {
  const h = {
    downloads: 0,
    progress: (_d: number, _t: number) => {},
    finish: () => {},
    fail: (_e: Error) => {},
    download: ((o) =>
      new Promise((resolve, reject) => {
        h.downloads++
        h.progress = o.onProgress
        h.fail = reject
        h.finish = () => {
          mkdirSync(join(o.cacheDir, 'chrome'), { recursive: true })
          const zip = join(o.cacheDir, 'chrome', `${o.buildId}-chrome-mac-arm64.zip`)
          writeFileSync(zip, GOOD)
          resolve({ archivePath: zip })
        }
      })) as Download,
  }
  return h
}

/** A service with no browser, and a real installer over a download the test holds. `target: null` is a computer that cannot install. */
function without(target: { id: string; mb: number } | null = { id: 'mac_arm', mb: 202 }) {
  const dir = mkdtempSync(join(tmpdir(), 'talos-view-install-'))
  dirs.push(dir)
  const h = held()
  r = rig([{ url: 'https://example.com/', title: 'Example' }], {
    installer: (clock) =>
      new BrowserInstaller({
        clock,
        log: createLogger(null, 'error', () => {}),
        cacheDir: dir,
        target: target && { ...target, sha256: createHash('sha256').update(GOOD).digest('hex') },
        download: h.download,
        unpack: async (_zip, into) => {
          const bin = join(
            into,
            'chrome-mac-arm64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing',
          )
          mkdirSync(join(bin, '..'), { recursive: true })
          writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
        },
      }),
  })
  r.chrome.reachable = false
  r.chrome.wsUrl = null
  r.chrome.notInstalled = true
  r.chrome.reason = "The browser isn't installed on this computer yet."
  return { h, dir }
}
const installs = (id: string) =>
  r
    .of('browser.install', id)
    .filter((f) => !('installable_mb' in f))
    .map((f) => f.pct)
/** The keeper started the new browser: the way the wiring tells the service. */
const launched = () => {
  r.chrome.reachable = true
  r.chrome.wsUrl = r.cdp.url
  r.chrome.notInstalled = false
  r.service.chromeChanged()
}
const closedOf = (id: string) => r.of('browser.closed', id)

describe('a browser that is not installed', () => {
  test('an open without install is refused with plain words and the size of the install, and nothing is downloaded', async () => {
    const x = without()
    const id = await r.open()
    expect(closedOf(id)).toHaveLength(1)
    expect(closedOf(id)[0]).toMatchObject({ why: 'refused', reason: NOT_INSTALLED })
    // the hint is its own frame, sent just before the close; the close keeps its old shape
    expect(closedOf(id)[0]).not.toHaveProperty('installable_mb')
    expect(offers(id)).toMatchObject([{ pct: 0, installable_mb: 202 }])
    expect(ending(id).map((f: Raw) => f.type)).toEqual(['browser.install', 'browser.closed'])
    expect(x.h.downloads).toBe(0)
    expect(r.chrome.rechecks).toBe(0)
    expect(r.service.viewCount()).toBe(0)
  })

  test('a Mac that cannot install says nothing about installing, with or without install:true', async () => {
    const x = without(null)
    const a = await r.open()
    const b = await r.open(vid(), undefined, { max_w: 800, max_h: 600, install: true })
    for (const id of [a, b]) {
      expect(closedOf(id)).toHaveLength(1)
      expect(closedOf(id)[0]).not.toHaveProperty('installable_mb')
      expect(offers(id)).toEqual([])
      expect(closedOf(id)[0]?.reason).toBe(NOT_INSTALLED.replace('this Mac', 'this computer'))
    }
    expect(x.h.downloads).toBe(0)
  })

  test('a browser that is down for another reason carries no installable_mb', async () => {
    without()
    r.chrome.notInstalled = false
    r.chrome.reason = 'Chrome ended.'
    const id = await r.open(vid(), undefined, { max_w: 800, max_h: 600, install: true })
    expect(closedOf(id)[0]).toMatchObject({ why: 'refused', reason: 'Chrome ended.' })
    expect(closedOf(id)[0]).not.toHaveProperty('installable_mb')
    expect(offers(id)).toEqual([])
  })

  test('no installer at all (a bridge that runs a named Chrome): the plain refusal, as before', async () => {
    r = rig()
    r.chrome.reachable = false
    r.chrome.notInstalled = true
    r.chrome.reason = 'It is not there.'
    const id = await r.open(vid(), undefined, { max_w: 800, max_h: 600, install: true })
    expect(closedOf(id)[0]).toMatchObject({ why: 'refused', reason: 'It is not there.' })
    expect(closedOf(id)[0]).not.toHaveProperty('installable_mb')
    expect(offers(id)).toEqual([])
  })
})

describe('install: true', () => {
  test('installs, tells the page the percent, asks the keeper to look again, and opens the view by itself when Chrome is up', async () => {
    const { h } = without()
    const id = vid()
    const opened = r.service.open({ view_id: id, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => installs(id).length === 1 && h.downloads === 1, 'the first word and the download')
    expect(installs(id)).toEqual([0])
    r.clock.advance(1000)
    h.progress(50, 100)
    expect(installs(id)).toEqual([0, 50])
    h.finish()
    await until(() => r.chrome.rechecks === 1, 'the keeper asked to look')
    // nothing has been closed or shown yet: the view waits for Chrome
    expect(closedOf(id)).toEqual([])
    expect(r.service.viewCount()).toBe(1)
    launched()
    await opened
    expect(r.of('browser.tabs', id)).toHaveLength(1)
    r.cdp.paint(fakeJpeg(640, 400))
    await until(() => r.frames(id).length === 1, 'the first picture')
    expect(closedOf(id)).toEqual([])
    for (const f of r.sent) expect(parseFrame(f as unknown as Frame).ok, String(f.type)).toBe(true)
  })

  test('the 20 s wait for a first word does not end a view that is installing, however long the download takes', async () => {
    const { h } = without()
    const id = vid()
    void r.service.open({ view_id: id, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => installs(id).length === 1 && h.downloads === 1, 'the first word and the download')
    r.clock.advance(BROWSER_ANSWER_MS * 3)
    expect(closedOf(id)).toEqual([])
    expect(r.service.viewCount()).toBe(1)
    h.finish()
    await until(() => r.chrome.rechecks === 1, 'the keeper asked to look')
    launched()
    await until(() => r.of('browser.tabs', id).length === 1, 'the view')
  })

  test('a failed install ends the view with the reason in plain words, after an offer frame so the page can offer it again', async () => {
    const { h } = without()
    const id = vid()
    void r.service.open({ view_id: id, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => installs(id).length === 1 && h.downloads === 1, 'the first word and the download')
    h.fail(new Error('getaddrinfo ENOTFOUND storage.googleapis.com'))
    await until(() => closedOf(id).length === 1, 'the closed frame')
    expect(closedOf(id)[0]).toMatchObject({
      why: 'refused',
      reason: SORRY,
    })
    expect(closedOf(id)[0]).not.toHaveProperty('installable_mb')
    expect(ending(id).map((f: Raw) => f.type)).toEqual(['browser.install', 'browser.closed'])
    expect(offers(id)).toMatchObject([{ pct: 0, installable_mb: 202 }])
    expect(JSON.stringify(closedOf(id)[0])).not.toContain('googleapis')
    expect(r.service.viewCount()).toBe(0)
    expect(r.chrome.rechecks).toBe(0)
    // and it can be tried again at once, as a new view
    const again = vid()
    void r.service.open({ view_id: again, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => installs(again).length === 1 && h.downloads === 2, 'the new install')
    expect(h.downloads).toBe(2)
  })

  test('two opens with install:true share one download; both pages hear the progress; both open', async () => {
    const { h } = without()
    const a = vid()
    const b = vid()
    void r.service.open({ view_id: a, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => installs(a).length === 1 && h.downloads === 1, 'the first install')
    r.clock.advance(1000)
    h.progress(30, 100)
    void r.service.open({ view_id: b, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    // the second page is told where the shared download has got to at once
    await until(() => installs(b).length === 1, 'the joined install')
    expect(installs(b)).toEqual([30])
    r.clock.advance(1000)
    h.progress(60, 100)
    expect(installs(a)).toEqual([0, 30, 60])
    expect(installs(b)).toEqual([30, 60])
    expect(h.downloads).toBe(1)
    h.finish()
    await until(() => r.chrome.rechecks >= 1, 'the keeper asked to look')
    launched()
    await until(() => r.of('browser.tabs', a).length === 1 && r.of('browser.tabs', b).length === 1, 'both views')
    expect(h.downloads).toBe(1)
  })

  test('the owner closing the view while it installs ends it at once; when the install ends nothing opens for it', async () => {
    const { h } = without()
    const id = vid()
    void r.service.open({ view_id: id, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => installs(id).length === 1 && h.downloads === 1, 'the first word and the download')
    r.service.close(id, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => closedOf(id).length === 1, 'the end')
    expect(closedOf(id)[0]).toMatchObject({ why: 'ended' })
    const before = r.sent.length
    r.clock.advance(1000)
    h.progress(80, 100)
    h.finish()
    await until(() => r.chrome.rechecks === 1, 'the install finished all the same')
    launched()
    await Bun.sleep(t(30)) // timing-ok: gives anything wrongly opened a chance to show
    expect(r.sent.slice(before).filter((f: Raw) => f.view_id === id)).toEqual([])
    expect(r.service.viewCount()).toBe(0)
  })

  test("installed, but Chrome does not come up in time: the view ends with the keeper's own words, not an install offer", async () => {
    const { h } = without()
    const id = vid()
    void r.service.open({ view_id: id, max_w: 800, max_h: 600, install: true }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => installs(id).length === 1 && h.downloads === 1, 'the first word and the download')
    h.finish()
    await until(() => r.chrome.rechecks === 1, 'the keeper asked to look')
    r.chrome.notInstalled = false
    r.chrome.reason = 'Chrome did not start listening. Something else may be using its port.'
    r.clock.advance(60_000)
    await until(() => closedOf(id).length === 1, 'the end')
    expect(closedOf(id)[0]).toMatchObject({ why: 'refused', reason: r.chrome.reason })
    expect(closedOf(id)[0]).not.toHaveProperty('installable_mb')
    expect(offers(id)).toEqual([])
  })
})
