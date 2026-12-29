// The supervisor's owner lines that failed to post are tried again (#2090): the same frame each time, backing off, dropped when
// they no longer apply. A fake clock drives every wait.
import { describe, expect, it } from 'bun:test'
import { type Clock, fakeClock } from '@talos-app/testkit'
import { RelayHttpError } from '../../src/relay-http.ts'
import { noticeOutbox } from '../../src/supervisor/notice-outbox.ts'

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
})
