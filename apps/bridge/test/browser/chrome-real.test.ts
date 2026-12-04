// The browser panel on a REAL Chrome for Testing (headed, window off screen), in a throw-away profile on a port of its own: it launches, its pictures
// arrive, the owner's clicks and keys land where they were aimed, a tab the agent opens is followed, a second keeper takes it over
// instead of launching twice, and a login cookie is still there after a stop and a new start. Never the owner's profile or port.
// Skipped, with the reason, where Chrome for Testing is not installed. TALOS_TEST_CHROME names another binary.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BROWSER_VIEW_FEATURE,
  type BrowserEventT,
  b64urlDecode,
  type Frame,
  newUlid,
  parseFrame,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { mkFrame, t, waitFor } from '@talos-app/testkit'
import { type Cdp, connectCdp } from '../../src/browser/cdp.ts'
import { ChromeKeeper } from '../../src/browser/chrome.ts'
import { findChromeForTesting } from '../../src/browser/find-chrome.ts'
import { BrowserService, jpegSize } from '../../src/browser/view.ts'
import { realClock } from '../../src/clock.ts'
import { bridgeFeatures } from '../../src/handshake.ts'
import { createLogger } from '../../src/log.ts'
import { type Harness, startHarness } from '../helpers.ts'

setDefaultTimeout(t(120_000))

const binary = process.env.TALOS_TEST_CHROME ?? findChromeForTesting(homedir())
const have = binary !== null && existsSync(binary)
if (!have) console.log('chrome-real: skipped, Chrome for Testing is not installed on this computer')

type Raw = Record<string, unknown>
const PAGE = `<!doctype html><title>start</title><body style="margin:0;background:#fff">
<button id=b style="position:absolute;left:100px;top:100px;width:200px;height:100px"
 onclick="document.title='clicked';document.body.style.background='#c00'">go</button>
<input id=i style="position:absolute;left:100px;top:300px;width:400px;height:40px">
<form onsubmit="document.title='sent:'+i.value;return false"><input id=f style="position:absolute;left:100px;top:400px"></form>`
const DATA_URL = `data:text/html,${encodeURIComponent(PAGE)}`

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
  const sent: Raw[] = []
  let keeper: ChromeKeeper
  let service: BrowserService
  let agent: Cdp
  let page = ''
  const viewId = `bv_${newUlid()}`
  let n = 0
  let acked = 0

  const until = (cond: () => boolean, what: string) => waitFor(cond, t(20_000), what)
  const makeKeeper = () => {
    const k = new ChromeKeeper({ clock: realClock, log, profileDir: join(dir, 'profile'), port, binary: () => binary })
    keepers.push(k)
    return k
  }
  const frames = () => sent.filter((f) => f.type === 'browser.frame')
  /** Acks what has arrived, as the page does for every picture it draws. */
  const draw = () => {
    const last = frames().at(-1)?.seq as number | undefined
    if (!last || last <= acked) return
    acked = last
    service.ack(viewId, last)
  }
  const input = (ev: BrowserEventT) => service.input({ view_id: viewId, n: ++n, ev }, 'd_aaaaaaaaaaaaaaaaaaaa')
  /** Reads the page the way the agent's own client would. */
  const evaluate = async (expression: string): Promise<unknown> =>
    (await agent.send<{ result: { value: unknown } }>('Runtime.evaluate', { expression, returnByValue: true }, page))
      .result.value
  const untilPage = async (expression: string, want: unknown) => {
    let got: unknown
    const end = Date.now() + t(20_000)
    while (Date.now() < end) {
      // a read that lands as the page navigates is refused (its context is gone): read again
      got = await evaluate(expression).catch(() => undefined)
      if (got === want) return
      draw()
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(got).toBe(want)
  }
  /** A page position in CSS pixels as pixels of the latest picture. */
  const inFrame = async (x: number, y: number) => {
    const f = frames().at(-1) as Raw
    const [cw, ch] = (await evaluate('[innerWidth, innerHeight]')) as [number, number]
    return { x: Math.round((x * (f.w as number)) / cw), y: Math.round((y * (f.h as number)) / ch) }
  }

  beforeAll(async () => {
    port = await freePort()
    keeper = makeKeeper()
    keeper.start()
    await until(() => keeper.reachable, `Chrome to start (${keeper.reason})`)
    service = new BrowserService({
      clock: realClock,
      log,
      send: (f: Frame) => {
        sent.push(f as unknown as Raw)
        return true
      },
      chrome: keeper,
      connect: (url) => connectCdp(url),
    })
  })

  afterAll(async () => {
    agent?.close()
    await service?.dispose()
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

  test('sites see a real Chrome, never HeadlessChrome', async () => {
    const v = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { 'User-Agent': string }
    expect(v['User-Agent']).toContain('Chrome/')
    expect(v['User-Agent']).not.toContain('Headless')
  })

  test('a page the agent opens is told nothing headless: not by the user agent, its hints or a worker', async () => {
    const headers: Array<Record<string, string>> = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) => {
        headers.push(Object.fromEntries(req.headers))
        return new Response('<!doctype html><title>who</title>', { headers: { 'content-type': 'text/html' } })
      },
    })
    const own = await connectCdp(keeper.wsUrl as string)
    try {
      const { targetId } = await own.send<{ targetId: string }>('Target.createTarget', {
        url: `http://127.0.0.1:${server.port}/`,
      })
      const { sessionId } = await own.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
      const ask = async (expression: string): Promise<string> =>
        (
          await own.send<{ result: { value: string } }>(
            'Runtime.evaluate',
            { expression, returnByValue: true, awaitPromise: true },
            sessionId,
          )
        ).result.value
      const end = Date.now() + t(20_000)
      while ((await ask('document.title').catch(() => '')) !== 'who' && Date.now() < end)
        await new Promise((r) => setTimeout(r, 50))
      // a loopback page is a secure one, so it has the hints
      const brands = JSON.parse(await ask('JSON.stringify(navigator.userAgentData.brands)')) as Array<{ brand: string }>
      expect(brands.map((b) => b.brand)).toContain('Chromium')
      const more = await ask(
        "navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'uaFullVersion']).then(JSON.stringify)",
      )
      const worker = await ask(`new Promise((done) => {
        const code = 'postMessage(JSON.stringify([navigator.userAgent, navigator.userAgentData.brands]))'
        new Worker(URL.createObjectURL(new Blob([code]))).onmessage = (e) => done(e.data)
      })`)
      const first = headers[0] as Record<string, string>
      expect(first['sec-ch-ua']).toContain('Chromium')
      for (const said of [
        JSON.stringify(brands),
        more,
        worker,
        await ask('navigator.userAgent'),
        JSON.stringify(first),
      ])
        expect(said).not.toMatch(/headless/i)
      await own.send('Target.closeTarget', { targetId })
    } finally {
      own.close()
      server.stop(true)
    }
  })

  test('a view gets JPEG pictures that fit the size asked for', async () => {
    if (keeper.pid) pids.push(keeper.pid)
    await service.open({ view_id: viewId, max_w: 800, max_h: 600 }, 'd_aaaaaaaaaaaaaaaaaaaa')
    await until(() => frames().length > 0, 'the first picture')
    const f = frames()[0] as Raw
    const size = jpegSize(b64urlDecode(f.jpeg as string))
    expect(size).toEqual({ w: f.w as number, h: f.h as number })
    expect(f.w as number).toBeLessThanOrEqual(800)
    expect(f.h as number).toBeLessThanOrEqual(600)
    expect(parseFrame(f).ok).toBe(true)
    draw()
  })

  test('a page that churns and then stops: pictures keep to the pace, and the last one is how it stopped', async () => {
    const churn = `<body style="margin:0;background:#fff"><canvas id=c width=800 height=500></canvas><script>
      const g = c.getContext('2d')
      let left = 150
      const step = () => {
        if (left-- <= 0) { g.clearRect(0, 0, 800, 500); document.title = 'still'; return }
        for (let i = 0; i < 600; i++) {
          g.fillStyle = 'hsl(' + Math.random() * 360 + ' 90% 50%)'
          g.fillRect(Math.random() * 800, Math.random() * 500, 12, 12)
        }
        requestAnimationFrame(step)
      }
      step()
    </script>`
    const own = await connectCdp(keeper.wsUrl as string)
    const { targetId } = await own.send<{ targetId: string }>('Target.createTarget', {
      url: `data:text/html,${encodeURIComponent(churn)}`,
    })
    const size = (f: Raw | undefined) => (f ? b64urlDecode(f.jpeg as string).length : 0)
    const mine = () => frames().filter((f) => f.tab_id === targetId)
    await until(() => {
      draw()
      return mine().some((f) => size(f) > 20_000)
    }, 'a picture of the churning page')
    const started = { at: Date.now(), count: mine().length }
    await until(() => {
      draw()
      return mine().at(-1)?.title === 'still'
    }, 'the page to stop')
    const seconds = (Date.now() - started.at) / 1000
    expect(mine().length - started.count).toBeLessThanOrEqual(Math.ceil(seconds * 12) + 1)
    // the blank page is a few thousand bytes, any churning one far more
    await until(() => {
      draw()
      return size(mine().at(-1)) < 10_000
    }, 'the picture of how it stopped')
    await own.send('Target.closeTarget', { targetId })
    own.close()
  })

  test('a click and typing land where they were aimed, on a page the agent opened', async () => {
    agent = await connectCdp(keeper.wsUrl as string)
    const { targetId } = await agent.send<{ targetId: string }>('Target.createTarget', { url: DATA_URL })
    page = (await agent.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })).sessionId
    await untilPage('document.readyState + document.title', 'completestart')
    await until(() => frames().some((f) => f.tab_id === targetId), 'a picture of the new tab')
    draw()
    const before = frames().length
    input({ type: 'click', ...(await inFrame(200, 150)), button: 'left', count: 1 })
    await untilPage('document.title', 'clicked')
    await until(() => frames().length > before, 'a picture after the click')
    input({ type: 'click', ...(await inFrame(150, 320)), button: 'left', count: 1 })
    await untilPage('document.activeElement.id', 'i')
    input({ type: 'text', s: 'hello owner' })
    await untilPage('i.value', 'hello owner')
    for (const down of [true, false]) input({ type: 'key', key: 'Backspace', code: 'Backspace', mods: [], down })
    await untilPage('i.value', 'hello owne')
    input({ type: 'key', key: 'a', code: 'KeyA', mods: ['meta'], down: true })
    input({ type: 'key', key: 'a', code: 'KeyA', mods: ['meta'], down: false })
    input({ type: 'text', s: 'replaced' })
    await untilPage('i.value', 'replaced')
    await evaluate('f.focus()')
    input({ type: 'text', s: 'form' })
    for (const down of [true, false]) input({ type: 'key', key: 'Enter', code: 'Enter', mods: [], down })
    await untilPage('document.title', 'sent:replaced')
    expect(sent.filter((f) => f.type === 'browser.closed')).toEqual([])
  })

  test('a drag selects text: press, move with the button held, release', async () => {
    await evaluate(
      "document.body.insertAdjacentHTML('beforeend','<p style=\"position:absolute;left:100px;top:500px;margin:0;font:30px monospace\">selectable words here</p>')",
    )
    input({ type: 'down', ...(await inFrame(101, 515)), button: 'left' })
    input({ type: 'move', ...(await inFrame(300, 515)) })
    input({ type: 'up', ...(await inFrame(300, 515)), button: 'left' })
    await untilPage("String(getSelection()).startsWith('select')", true)
  })

  test('the address bar, back, and a new tab work', async () => {
    input({ type: 'nav', url: 'about:blank' })
    await untilPage('location.href', 'about:blank')
    input({ type: 'back' })
    await untilPage('location.protocol', 'data:')
    const tabs = () => (sent.filter((f) => f.type === 'browser.tabs').at(-1)?.tabs ?? []) as Raw[]
    const count = tabs().length
    input({ type: 'tab', op: 'new' })
    await until(() => tabs().length === count + 1, 'a new tab listed')
    const fresh = tabs().find((x) => x.active)?.tab_id as string
    await until(() => {
      draw()
      return frames().at(-1)?.tab_id === fresh
    }, 'its picture')
  })

  test("with the agent's library holding every page 'in front', its tab switches are still followed", async () => {
    // what Playwright does to each page it drives: after this no page ever says it went out of sight
    const hold = async (url: string) => {
      const { targetId } = await agent.send<{ targetId: string }>('Target.createTarget', { url })
      const { sessionId } = await agent.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId,
        flatten: true,
      })
      await agent.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId)
      return { targetId, sessionId }
    }
    const one = await hold('data:text/html,<title>one</title>one')
    const two = await hold('data:text/html,<title>two</title>two')
    const showing = (tab: string) =>
      until(
        () => {
          draw()
          return frames().at(-1)?.tab_id === tab
        },
        `a picture of ${tab.slice(0, 6)}`,
      )
    await showing(two.targetId)
    await agent.send('Page.bringToFront', {}, one.sessionId)
    await showing(one.targetId)
    await agent.send('Page.bringToFront', {}, two.sessionId)
    await showing(two.targetId)
    await agent.send('Runtime.evaluate', { expression: "document.title='two, renamed'" }, two.sessionId)
    await until(() => {
      const tabs = (sent.filter((f) => f.type === 'browser.tabs').at(-1)?.tabs ?? []) as Raw[]
      return tabs.some((x) => x.active && x.title === 'two, renamed')
    }, 'the new title')
  })

  test('closing every tab leaves the browser running, with a blank tab in view', async () => {
    const tabs = () => (sent.filter((f) => f.type === 'browser.tabs').at(-1)?.tabs ?? []) as Raw[]
    const before = tabs().map((x) => x.tab_id as string)
    expect(before.length).toBeGreaterThan(1)
    for (const tab_id of before) input({ type: 'tab', op: 'close', tab_id })
    await until(() => {
      draw()
      const now = tabs()
      return (
        now.length === 1 && !before.includes(now[0]?.tab_id as string) && frames().at(-1)?.tab_id === now[0]?.tab_id
      )
    }, 'a fresh tab and its picture')
    expect(keeper.reachable).toBe(true)
    expect(sent.filter((f) => f.type === 'browser.closed')).toEqual([])
    const { targetId } = await agent.send<{ targetId: string }>('Target.createTarget', { url: DATA_URL })
    page = (await agent.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })).sessionId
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
    await next.stop()
    await agent.send('Storage.setCookies', {
      cookies: [{ name: 'login', value: 'yes', domain: 'example.com', path: '/', expires: Date.now() / 1000 + 86_400 }],
    })
    agent.close()
    await service.dispose()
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

// skip: needs Chrome for Testing installed on this computer
describe.skipIf(!have)('the process that started Chrome ends', () => {
  test('Chrome runs on after it, and the next keeper takes it over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-chrome-real-'))
    const profileDir = join(dir, 'profile')
    const port = await freePort()
    const src = join(import.meta.dir, '../../src')
    const bridge = join(dir, 'bridge.ts')
    writeFileSync(
      bridge,
      `import { ChromeKeeper } from ${JSON.stringify(join(src, 'browser/chrome.ts'))}
import { realClock } from ${JSON.stringify(join(src, 'clock.ts'))}
import { createLogger } from ${JSON.stringify(join(src, 'log.ts'))}
const k = new ChromeKeeper({ clock: realClock, log: createLogger(null, 'error', () => {}),
  profileDir: ${JSON.stringify(profileDir)}, port: ${port}, binary: () => ${JSON.stringify(binary)} })
k.start()
while (!k.reachable) await Bun.sleep(50)
console.log(JSON.stringify([k.pid, k.wsUrl]))
await k.stop()
process.exit(0)
`,
    )
    const log = createLogger(null, 'error', () => {})
    const next = new ChromeKeeper({ clock: realClock, log, profileDir, port, binary: () => binary })
    let pid: number | undefined
    try {
      const run = Bun.spawn([process.execPath, bridge], { stdout: 'pipe', stderr: 'inherit' })
      const [started, url] = JSON.parse(await new Response(run.stdout).text()) as [number, string]
      pid = started
      expect(await run.exited).toBe(0)
      next.start()
      await waitFor(() => next.reachable, t(20_000), `taken over (${next.reason})`)
      expect(next.wsUrl).toBe(url)
      // it still does its work with nobody reading what it writes
      const cdp = await connectCdp(url)
      const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: DATA_URL })
      await cdp.send('Target.closeTarget', { targetId })
      cdp.close()
    } finally {
      await next.close()
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL') // only the process this test's own child started
        } catch {
          // already gone
        }
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
})

// skip: needs Chrome for Testing installed on this computer
describe.skipIf(!have)('the whole way: the real bridge and a real Chrome', () => {
  test('signed frames drive the page; an unsigned, changed, old or replayed input does nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-chrome-real-'))
    const keeper = new ChromeKeeper({
      clock: realClock,
      log: createLogger(null, 'error', () => {}),
      profileDir: join(dir, 'profile'),
      port: 0,
      binary: () => binary,
    })
    let h: Harness | undefined
    let agent: Cdp | undefined
    let pid: number | undefined
    try {
      h = await startHarness({ relay: { relayFeatures: [WIDE_FEATURES_FEATURE] }, bridge: { browser: { keeper } } })
      const x = h
      await waitFor(() => keeper.reachable, t(20_000), `Chrome to start (${keeper.reason})`)
      pid = keeper.pid
      expect(bridgeFeatures(x.bridge.ctx)).toContain(BROWSER_VIEW_FEATURE)
      agent = await connectCdp(keeper.wsUrl as string)
      const { targetId } = await agent.send<{ targetId: string }>('Target.createTarget', { url: DATA_URL })
      const { sessionId } = await agent.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId,
        flatten: true,
      })
      const read = async (expression: string): Promise<unknown> =>
        (
          await (agent as Cdp).send<{ result: { value: unknown } }>(
            'Runtime.evaluate',
            { expression, returnByValue: true },
            sessionId,
          )
        ).result.value
      const fromBridge = (type: string) =>
        x.relay.frames
          .filter((r) => r.direction === 'from_bridge' && (r.raw as Raw).type === type)
          .map((r) => r.raw as Raw)
      const push = (f: Raw) => void x.relay.sendToBridge(f, { durable: false })
      let acked = 0
      const untilPage = async (expression: string, want: unknown) => {
        const end = Date.now() + t(20_000)
        let got = await read(expression).catch(() => undefined)
        while (got !== want && Date.now() < end) {
          const last = fromBridge('browser.frame').at(-1)?.seq as number
          if (last > acked) {
            acked = last
            push({ ...mkFrame('browser.ack'), view_id: id, upto: last })
          }
          await new Promise((r) => setTimeout(r, 50))
          // a page that is loading refuses the question: asked again
          got = await read(expression).catch(() => got)
        }
        expect(got).toBe(want)
      }

      const id = `bv_${newUlid()}`
      push(await x.app.sign({ ...mkFrame('browser.open'), view_id: id, max_w: 800, max_h: 600 }))
      await waitFor(
        () => fromBridge('browser.frame').some((f) => f.tab_id === targetId),
        t(20_000),
        'a picture of the page',
      )
      expect(fromBridge('browser.tabs').length).toBeGreaterThan(0)
      const picture = fromBridge('browser.frame').at(-1) as Raw
      expect(jpegSize(b64urlDecode(picture.jpeg as string))).toEqual({ w: picture.w as number, h: picture.h as number })
      const [cw, ch] = (await read('[innerWidth, innerHeight]')) as [number, number]
      const at = (px: number, py: number) => ({
        x: Math.round((px * (picture.w as number)) / cw),
        y: Math.round((py * (picture.h as number)) / ch),
      })
      const input = (n: number, ev: BrowserEventT, ts?: string) =>
        x.app.sign({ ...mkFrame('browser.input', {}, ts), view_id: id, n, ev })

      // input is aimed at the newest picture the page says it drew
      acked = picture.seq as number
      push({ ...mkFrame('browser.ack'), view_id: id, upto: acked })
      const click = await input(1, { type: 'click', ...at(150, 320), button: 'left', count: 1 })
      push(click)
      await untilPage('document.activeElement.id', 'i')
      const first = await input(2, { type: 'text', s: 'signed' })
      push(first)
      await untilPage('i.value', 'signed')

      const { osig: _o, ...unsigned } = await input(3, { type: 'text', s: 'unsigned' })
      const changed = { ...(await input(3, { type: 'text', s: 'a' })), ev: { type: 'text', s: 'changed' } }
      const old = await input(3, { type: 'text', s: 'old' }, new Date(Date.now() - 3 * 60_000).toISOString())
      for (const f of [unsigned, changed, old, first]) push(f as Raw)
      await waitFor(
        () =>
          [unsigned, changed, old].every((f) =>
            x.relay.frames.some((r) => r.direction === 'from_bridge' && (r.raw as Raw).ref === f.id),
          ),
        t(10_000),
        'three refusals',
      )
      push(await input(3, { type: 'text', s: '+good' }))
      await untilPage('i.value', 'signed+good') // the good one was last: everything before it has been handled
      push(await input(4, { type: 'nav', url: 'about:blank' }))
      await untilPage('location.href', 'about:blank')
      expect(fromBridge('browser.closed')).toEqual([])
    } finally {
      agent?.close()
      await h?.stop() // stops the keeper too, as a bridge does
      await keeper.stop()
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL') // only the process this test started
        } catch {
          // already gone
        }
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
})
