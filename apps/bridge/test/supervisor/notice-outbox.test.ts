// The supervisor's owner lines that failed to post are tried again (#2090): the same frame each time, backing off, dropped when
// they no longer apply. A fake clock drives every wait.
import { describe, expect, it } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Clock, fakeClock } from '@talos-app/testkit'
import { RelayHttpError } from '../../src/relay-http.ts'
import { NOTICE_RETRY, noticeOutbox } from '../../src/supervisor/notice-outbox.ts'
import { ownerTeller } from '../../src/supervisor/notices.ts'
import { tempHome } from '../helpers.ts'

type Frame = { id: string; text: string }
type Audit = [string, Record<string, string> | undefined]

const START = '2026-03-02T10:00:00.000Z'
/** Lets every promise the outbox is waiting on settle (the fake posts answer at once). */
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

function rig(o: { running?: () => boolean } = {}) {
  const fake = fakeClock(START)
  const asked: number[] = []
  const clock: Clock = {
    now: () => fake.now(),
    setTimeout: (fn, ms) => {
      asked.push(ms)
      return fake.setTimeout(fn, ms)
    },
    clearTimeout: (h) => fake.clearTimeout(h),
  }
  const tries: Array<{ id: string; at: number }> = []
  const delivered: string[] = []
  const audits: Audit[] = []
  const state: { failure: (() => Error) | null } = { failure: null }
  const flight = { now: 0, max: 0 }
  const outbox = noticeOutbox<Frame>({
    clock,
    post: async (f) => {
      tries.push({ id: f.id, at: fake.now() })
      flight.max = Math.max(flight.max, ++flight.now)
      try {
        await Promise.resolve()
        if (state.failure) throw state.failure()
        delivered.push(f.id)
      } finally {
        flight.now--
      }
    },
    mainRunning: o.running ?? (() => false),
    audit: (e, f) => audits.push([e, f]),
  })
  const stop = (id: string, text = id) => outbox.send({ bound: 'stop', thread: 'inbox', text, frame: { id, text } })
  const info = (id: string, text = id) => outbox.send({ bound: 'info', thread: 'inbox', text, frame: { id, text } })
  const dns = () => Object.assign(new Error('getaddrinfo EAI_AGAIN relay.example.com'), { code: 'EAI_AGAIN' })
  return { flight, fake, clock, asked, tries, delivered, audits, state, outbox, stop, info, dns }
}
const dropped = (audits: Audit[]) => audits.filter((a) => a[0] === 'post_dropped').map((a) => a[1]?.why)

describe('the notice outbox', () => {
  it('keeps the numbers the owner was promised', () => {
    expect(NOTICE_RETRY).toEqual({ first_ms: 5000, max_ms: 300000, info_max_age_ms: 86400000 })
  })

  it('a line lost to a DNS failure is not re-sent before 5 s, fails again at 5 s, goes out at 15 s: one frame, one id', async () => {
    const r = rig()
    r.state.failure = r.dns
    r.stop('m_one')
    await settle()
    expect(r.tries).toHaveLength(1)
    r.fake.advance(4999)
    await settle()
    expect(r.tries).toHaveLength(1)
    r.fake.advance(1)
    await settle()
    expect(r.tries).toHaveLength(2)
    r.state.failure = null
    r.fake.advance(10_000)
    await settle()
    expect(r.tries.map((x) => x.id)).toEqual(['m_one', 'm_one', 'm_one'])
    expect(r.delivered).toEqual(['m_one'])
    expect(r.asked.slice(0, 2)).toEqual([5000, 10_000])
    expect(r.outbox.size()).toBe(0)
    expect(r.fake.pending).toBe(0)
    r.fake.advance(3_600_000)
    await settle()
    expect(r.tries).toHaveLength(3)
  })

  it('a 4-day outage: no wait is longer than the cap, and the line goes out within one cap of the network coming back', async () => {
    const r = rig()
    r.state.failure = r.dns
    r.stop('m_long')
    await settle()
    const end = r.fake.now() + 4 * 86_400_000
    while (r.fake.now() < end) {
      r.fake.jump(NOTICE_RETRY.max_ms)
      await settle()
    }
    expect(Math.max(...r.asked)).toBe(NOTICE_RETRY.max_ms)
    expect(r.asked.slice(0, 8)).toEqual([5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000])
    const gaps = r.tries.slice(1).map((x, i) => x.at - (r.tries[i]?.at ?? 0))
    expect(Math.max(...gaps)).toBeLessThanOrEqual(NOTICE_RETRY.max_ms)
    expect(r.delivered).toEqual([])
    expect(r.outbox.size()).toBe(1)
    r.state.failure = null
    r.fake.jump(NOTICE_RETRY.max_ms)
    await settle()
    expect(r.delivered).toEqual(['m_long'])
  })

  it('20 identical failures write one post ok:0 line; a changed error writes another; a success says the try', async () => {
    const r = rig()
    r.state.failure = r.dns
    r.stop('m_x')
    await settle()
    for (let i = 0; i < 19; i++) {
      r.fake.jump(NOTICE_RETRY.max_ms)
      await settle()
    }
    expect(r.tries).toHaveLength(20)
    const failed = () => r.audits.filter((a) => a[0] === 'post' && a[1]?.ok === '0')
    expect(failed()).toHaveLength(1)
    expect(failed()[0]?.[1]).toMatchObject({ error: expect.stringContaining('EAI_AGAIN'), try: '1' })
    r.state.failure = () => new RelayHttpError(503, 'POST /bridge/post -> 503')
    r.fake.jump(NOTICE_RETRY.max_ms)
    await settle()
    expect(failed()).toHaveLength(2)
    expect(failed()[1]?.[1]).toMatchObject({ error: expect.stringContaining('503'), try: '21' })
    r.state.failure = null
    r.fake.jump(NOTICE_RETRY.max_ms)
    await settle()
    expect(r.audits.filter((a) => a[0] === 'post' && a[1]?.ok === '1')).toEqual([['post', { ok: '1', try: '22' }]])
  })

  it('an identical info line while one is pending makes one entry; a newer stop replaces the pending one', async () => {
    const r = rig()
    r.state.failure = r.dns
    r.info('m_a', 'same text')
    r.info('m_b', 'same text')
    r.info('m_c', 'other text')
    r.stop('m_s1', 'first stop')
    await settle()
    expect(r.outbox.size()).toBe(3)
    r.stop('m_s2', 'second stop')
    expect(r.outbox.size()).toBe(3)
    expect(dropped(r.audits)).toEqual(['replaced'])
    r.state.failure = null
    r.fake.advance(5000)
    await settle()
    expect(r.delivered).toEqual(['m_a', 'm_c', 'm_s2'])
  })

  it('holds at most 8 info lines; the 9th is dropped as queue_full', async () => {
    const r = rig()
    r.state.failure = r.dns
    for (let i = 0; i < 9; i++) r.info(`m_${i}`, `line ${i}`)
    await settle()
    expect(r.outbox.size()).toBe(8)
    expect(dropped(r.audits)).toEqual(['queue_full'])
  })

  it('a 400 is dropped (refused); a 503, a 401, a 408 and a 429 are retried', async () => {
    const r = rig()
    r.state.failure = () => new RelayHttpError(400, 'POST /bridge/post -> 400')
    r.stop('m_bad')
    await settle()
    expect(dropped(r.audits)).toEqual(['refused'])
    expect(r.audits.find((a) => a[0] === 'post_dropped')?.[1]).toMatchObject({ try: '1' })
    expect(r.outbox.size()).toBe(0)
    expect(r.fake.pending).toBe(0)
    for (const status of [503, 401, 408, 429]) {
      const q = rig()
      q.state.failure = () => new RelayHttpError(status, `POST /bridge/post -> ${status}`)
      q.stop('m_retry')
      await settle()
      expect(q.outbox.size()).toBe(1)
      expect(q.fake.pending).toBe(1)
      q.state.failure = null
      q.fake.advance(5000)
      await settle()
      expect(q.delivered).toEqual(['m_retry'])
    }
  })

  it('a missing or insecure relay address is dropped (no_relay); a missing key or env file is retried', async () => {
    const r = rig()
    r.state.failure = () => Object.assign(new Error('TALOS_APP_RELAY_URL is not set'), { code: 'no_relay' })
    r.stop('m_nr')
    await settle()
    expect(dropped(r.audits)).toEqual(['no_relay'])
    const k = rig()
    k.state.failure = () => Object.assign(new Error('ENOENT: bridge.key'), { code: 'ENOENT' })
    k.stop('m_key')
    await settle()
    expect(k.outbox.size()).toBe(1)
    k.state.failure = null
    k.fake.advance(5000)
    await settle()
    expect(k.delivered).toEqual(['m_key'])
  })

  it('one success sends everything queued, in order, one at a time', async () => {
    const r = rig()
    r.state.failure = r.dns
    r.info('m_1')
    r.info('m_2')
    r.stop('m_3')
    await settle()
    r.state.failure = null
    expect(r.outbox.size()).toBe(3)
    r.fake.advance(5000)
    await settle()
    expect(r.delivered).toEqual(['m_1', 'm_2', 'm_3'])
    expect(r.flight.max).toBe(1)
  })

  it('an info line is dropped as too_old after 24 h, but a stop is kept', async () => {
    const r = rig()
    r.state.failure = r.dns
    r.info('m_old')
    r.stop('m_stop')
    await settle()
    r.fake.set(r.fake.now() + NOTICE_RETRY.info_max_age_ms + 1)
    r.state.failure = null
    r.fake.jump(NOTICE_RETRY.max_ms)
    await settle()
    expect(dropped(r.audits)).toEqual(['too_old'])
    expect(r.delivered).toEqual(['m_stop'])
  })

  it('a pending stop is dropped when Main is running at the retry (main_running), and an info line is not', async () => {
    let running = false
    const r = rig({ running: () => running })
    r.state.failure = r.dns
    r.stop('m_stop')
    r.info('m_info')
    await settle()
    expect(r.tries.map((x) => x.id)).toEqual(['m_stop'])
    running = true
    r.state.failure = null
    r.fake.advance(5000)
    await settle()
    expect(dropped(r.audits)).toEqual(['main_running'])
    expect(r.audits.find((a) => a[0] === 'post_dropped')?.[1]).toMatchObject({ try: '1' })
    expect(r.delivered).toEqual(['m_info'])
  })

  it('a stop queued behind a failing line is checked at its first timed try: Main running drops it, the line before it still goes', async () => {
    let running = false
    const r = rig({ running: () => running })
    r.state.failure = r.dns
    r.info('m_a')
    await settle()
    r.stop('m_b')
    expect(r.tries.map((x) => x.id)).toEqual(['m_a'])
    running = true
    r.state.failure = null
    r.fake.advance(5000)
    await settle()
    expect(r.delivered).toEqual(['m_a'])
    expect(dropped(r.audits)).toEqual(['main_running'])
    expect(r.audits.find((a) => a[0] === 'post_dropped')?.[1]).toMatchObject({ try: '0' })
  })

  it('a stop sent while the status still says running goes out on its first, immediate try', async () => {
    const r = rig({ running: () => true })
    r.stop('m_first')
    await settle()
    expect(r.delivered).toEqual(['m_first'])
  })

  it('timers are unref ed so a pending retry never keeps the supervisor alive', async () => {
    const fake = fakeClock(START)
    let unrefs = 0
    const clock: Clock = {
      now: () => fake.now(),
      setTimeout: (fn, ms) => {
        const h = fake.setTimeout(fn, ms)
        return { h, unref: () => void unrefs++ }
      },
      clearTimeout: () => {},
    }
    const o = noticeOutbox<Frame>({
      clock,
      post: async () => {
        throw new Error('down')
      },
      mainRunning: () => false,
      audit: () => {},
    })
    o.send({ bound: 'stop', thread: 'inbox', text: 'x', frame: { id: 'a', text: 'x' } })
    await settle()
    expect(unrefs).toBe(1)
  })
})

describe('ownerTeller keeps a stop pending while the supervisor status says Main is stopped', () => {
  it('with a REAL supervisor-status.json (phase running) at the retry, nothing is sent and post_dropped main_running is audited', async () => {
    const home = tempHome()
    mkdirSync(home, { recursive: true })
    const fake = fakeClock(START)
    const audits: Audit[] = []
    const sent: string[] = []
    let down = true
    const tell = ownerTeller({
      home,
      view: 'tmux attach',
      notifySend: null,
      audit: (e, f) => audits.push([e, f]),
      clock: fake,
      postFrame: async (frame) => {
        sent.push(frame.message.id)
        if (down) throw new Error('getaddrinfo EAI_AGAIN relay.example.com')
      },
    })
    tell({ kind: 'sdk_line', text: 'Main could not find its configured Claude executable', stopped: true })
    await settle()
    expect(sent).toHaveLength(1)
    writeFileSync(join(home, 'supervisor-status.json'), JSON.stringify({ phase: 'running' }))
    down = false
    fake.advance(5000)
    await settle()
    expect(sent).toHaveLength(1)
    expect(dropped(audits)).toEqual(['main_running'])
  })
})
