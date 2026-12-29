// Skipped, with the reason, where Chrome for Testing is not installed. TALOS_TEST_CHROME names another binary.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { t, waitFor } from '@talos-app/testkit'
import { connectCdp } from '../../src/browser/cdp.ts'
import { ChromeKeeper } from '../../src/browser/chrome.ts'
import { findChromeForTesting } from '../../src/browser/find-chrome.ts'
import { realClock } from '../../src/clock.ts'
import { createLogger } from '../../src/log.ts'

setDefaultTimeout(t(120_000))

const binary = process.env.TALOS_TEST_CHROME ?? findChromeForTesting(homedir())
const have = binary !== null && existsSync(binary)
if (!have) console.log('chrome-real: skipped, Chrome for Testing is not installed on this computer')

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

// skip: needs Chrome for Testing installed on this computer
describe.skipIf(!have)('a real Chrome for Testing', () => {
  const dir = have ? mkdtempSync(join(tmpdir(), 'talos-chrome-real-')) : ''
  const log = createLogger(null, 'error', () => {})
  const keepers: ChromeKeeper[] = []
  const pids: number[] = []
  let port = 0
  let keeper: ChromeKeeper

  const until = (cond: () => boolean, what: string) => waitFor(cond, t(20_000), what)
  const makeKeeper = () => {
    const k = new ChromeKeeper({ clock: realClock, log, profileDir: join(dir, 'profile'), port, binary: () => binary })
    keepers.push(k)
    return k
  }

  beforeAll(async () => {
    port = await freePort()
    keeper = makeKeeper()
    keeper.start()
    await until(() => keeper.reachable, `Chrome to start (${keeper.reason})`)
  })

  afterAll(async () => {
    for (const k of keepers) await k.close()
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL') // only ever a process this file started, by its number
      } catch {
        // already gone
      }
    }
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  test('a second keeper takes the running browser over, and a login survives a stop and a start', async () => {
    const second = makeKeeper()
    second.start()
    await until(() => second.reachable, `taken over (${second.reason})`)
    expect(second.wsUrl).toBe(keeper.wsUrl)
    expect(second.pid).toBeUndefined() // not its child: it launched nothing
    await second.stop()
    await keeper.stop()
    // a routine stop leaves it running for the next bridge
    expect(keeper.reachable).toBe(false)
    const next = makeKeeper()
    next.start()
    await until(() => next.reachable, `taken over after a stop (${next.reason})`)
    expect(next.pid).toBeUndefined()
    const agent = await connectCdp(next.wsUrl as string)
    await next.stop()
    await agent.send('Storage.setCookies', {
      cookies: [{ name: 'login', value: 'yes', domain: 'example.com', path: '/', expires: Date.now() / 1000 + 86_400 }],
    })
    agent.close()
    await makeKeeper().close()
    await until(() => !existsSync(join(dir, 'profile', 'SingletonLock')), 'Chrome to end')
    const third = makeKeeper()
    third.start()
    await until(() => third.reachable, `Chrome again (${third.reason})`)
    if (third.pid) pids.push(third.pid)
    const again = await connectCdp(third.wsUrl as string)
    const { cookies } = await again.send<{ cookies: Array<{ name: string }> }>('Storage.getCookies')
    again.close()
    expect(cookies.map((c) => c.name)).toContain('login')
    await third.close()
  })
})
