// O6: ten awake minutes without the relay posts once to ntfy, and once more when it returns. Sleep is not silence.
import { describe, expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { RelaySilence, TICK_MS, validNtfyUrl } from '../src/relay-silence.ts'

const URL_OK = 'https://ntfy.example.com/secret-topic-123'
const MIN = 60_000

function rig(opts: { url?: string | undefined } = {}) {
  const clock = fakeClock()
  const posts: { url: string; body: string; headers: Record<string, string> }[] = []
  let connected = true
  const logs: string[] = []
  const log = {
    ...nullLogger,
    warn: (m: string, f?: Record<string, unknown>) => logs.push(`${m} ${JSON.stringify(f ?? {})}`),
  }
  const fetchFn = (async (url: string, init: RequestInit) => {
    posts.push({ url, body: String(init.body), headers: init.headers as Record<string, string> })
    return new Response('ok')
  }) as unknown as typeof fetch
  const s = new RelaySilence({
    url: 'url' in opts ? opts.url : URL_OK,
    connected: () => connected,
    clock,
    log,
    fetchFn,
  })
  return {
    clock,
    posts,
    logs,
    s,
    setConnected: (v: boolean) => {
      connected = v
    },
    /** Awake time passes: the clock moves in ticks, the way the real timer fires. */
    async awake(ms: number) {
      for (let t = 0; t < ms; t += TICK_MS) clock.advance(Math.min(TICK_MS, ms - t))
    },
    /** The lid closes: time passes with no timer running, then the next tick fires late. */
    async sleep(ms: number) {
      clock.set(clock.now() + ms)
      clock.advance(TICK_MS)
    },
  }
}

describe('RelaySilence', () => {
  test('nine minutes without the relay is quiet; ten posts once, and an hour more posts nothing further', async () => {
    const r = rig()
    r.s.start()
    r.setConnected(false)
    await r.awake(9 * MIN)
    expect(r.posts).toEqual([])
    await r.awake(MIN)
    expect(r.posts).toHaveLength(1)
    expect(r.posts[0]?.url).toBe(URL_OK)
    await r.awake(60 * MIN)
    expect(r.posts).toHaveLength(1)
    r.setConnected(true)
    await r.awake(MIN)
    await new Promise((done) => setTimeout(done, 0))
    expect(r.posts).toHaveLength(2)
  })

  test('sleep is not silence: a Mac that slept for hours does not alert on waking', async () => {
    const r = rig()
    r.s.start()
    r.setConnected(false) // the socket dies as the lid closes
    await r.sleep(6 * 60 * MIN)
    await r.awake(MIN)
    expect(r.posts).toEqual([])
  })

  test('only https (or a topic on this machine) is accepted; a bad URL is ignored and never logged', () => {
    expect(validNtfyUrl('https://ntfy.sh/abc')).toBe(true)
    expect(validNtfyUrl('http://127.0.0.1:9/abc')).toBe(true)
    expect(validNtfyUrl('http://ntfy.sh/abc')).toBe(false)
    expect(validNtfyUrl('ntfy.sh/abc')).toBe(false)
    const r = rig({ url: 'http://ntfy.sh/secret-topic-123' })
    expect(r.s.enabled).toBe(false)
    expect(r.logs.join('\n')).not.toContain('secret-topic')
  })
})
