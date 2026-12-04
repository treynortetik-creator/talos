// The Chrome-login import on a REAL Chrome for Testing (a throw-away profile on a port of its own, never the owner's): fixture
// cookies sealed with a test password are imported through the real DevTools connection, and read back with Network.getCookies.
// Skipped, with the reason, where Chrome for Testing is not installed. TALOS_TEST_CHROME names another binary.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { t, waitFor } from '@talos-app/testkit'
import { connectCdp } from '../../src/browser/cdp.ts'
import { ChromeKeeper } from '../../src/browser/chrome.ts'
import { importChromeLogins } from '../../src/browser/chrome-import.ts'
import { findChromeForTesting } from '../../src/browser/find-chrome.ts'
import { realClock } from '../../src/clock.ts'
import { createLogger } from '../../src/log.ts'
import { chromeDir, PASSWORD } from './chrome-fixture.ts'

setDefaultTimeout(t(120_000))

const binary = process.env.TALOS_TEST_CHROME ?? findChromeForTesting(homedir())
const have = binary !== null && existsSync(binary)
if (!have) console.log('chrome-import-real: skipped, Chrome for Testing is not installed on this computer')

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

// skip: needs Chrome for Testing installed on this computer
describe.skipIf(!have)('importing Chrome logins into a real Chrome for Testing', () => {
  const dir = have ? mkdtempSync(join(tmpdir(), 'talos-import-real-')) : ''
  let keeper: ChromeKeeper
  const nowSec = Math.floor(Date.now() / 1000)

  beforeAll(async () => {
    keeper = new ChromeKeeper({
      clock: realClock,
      log: createLogger(null, 'error', () => {}),
      profileDir: join(dir, 'profile'),
      port: await freePort(),
      binary: () => binary,
    })
    keeper.start()
    await waitFor(() => keeper.reachable, t(30_000), `Chrome to start (${keeper.reason})`)
  })
  afterAll(async () => {
    await keeper?.close()
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  test('the fixture cookies are in the browser afterwards, with their flags and expiry', async () => {
    const expires = nowSec + 86_400
    const chrome = chromeDir({
      version: 24,
      cookies: [
        { host: '.example.com', name: 'sid', value: 'secret-1', secure: true, httpOnly: true, samesite: 1, expires },
        { host: 'www.example.com', name: 'prefs', value: 'dark', path: '/app', expires: null },
        { host: '.example.com', name: 'gone', value: 'old', expires: nowSec - 100 },
      ],
    })
    const result = await importChromeLogins('Default', {
      chromeDir: chrome,
      keychainPassword: async () => PASSWORD,
      cdp: () => connectCdp(keeper.wsUrl as string),
      nowSec: () => nowSec,
    })
    expect(result).toEqual({ imported: 2, skipped: { 'already expired': 1 } })

    const cdp = await connectCdp(keeper.wsUrl as string)
    try {
      const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
      const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
      const { cookies } = await cdp.send<{ cookies: Array<Record<string, unknown>> }>(
        'Network.getCookies',
        { urls: ['https://www.example.com/app/'] },
        sessionId,
      )
      const by = Object.fromEntries(cookies.map((c) => [c.name as string, c]))
      expect(by.sid).toMatchObject({
        value: 'secret-1',
        domain: '.example.com',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
        session: false,
      })
      expect(Math.abs((by.sid?.expires as number) - expires)).toBeLessThan(2)
      expect(by.prefs).toMatchObject({ value: 'dark', domain: 'www.example.com', path: '/app', session: true })
      expect(by.gone).toBeUndefined()
    } finally {
      cdp.close()
    }
  })
})
