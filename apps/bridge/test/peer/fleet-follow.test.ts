// The follower over real links: two installs, each with its own relay; the sender's lead calls `fleet_status` while its bridge
// asks the other machine about the job (one `fleet_status` frame each way) and the answer finally lands. See fleet-follower.test.ts
// for the follower's rules on their own.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { newFleetJobId, newPeerMessageId, PEER_RETRY_HOURS } from '@talos-app/protocol'
import { sleep, t, waitFor } from '@talos-app/testkit'
import type { Bridge } from '../../src/bridge.ts'
import { fleetStatusText } from '../../src/peer/fleet-follower.ts'
import { arrivals, closeAll, fleetLink, fsend, jobOf, LONG, machine, outbox, tick } from './fleet-helpers.ts'
import { deliver, type Install, rowsOf, text } from './helpers.ts'

setDefaultTimeout(t(60_000))
afterEach(closeAll)

const status = async (w: Bridge, args: Record<string, unknown> = {}) => text(await w.callTool('fleet_status', args))
/** Calls fleet_status until its words hold `want` (or the time is up), then returns them. */
async function statusHas(w: Bridge, want: string, ms = t(8000)): Promise<string> {
  const end = Date.now() + ms
  for (;;) {
    const got = await status(w)
    if (got.includes(want) || Date.now() > end) return got
    await sleep(t(50)) // timing-ok: polls the lead's own read-only tool until the bridge has recorded the news
  }
}
const statusFrames = (h: Install) =>
  h.relay.frames.filter(
    (f) =>
      f.direction === 'to_bridge' &&
      f.raw.type === 'peer.message' &&
      (f.raw.msg as { kind?: string }).kind === 'fleet_status',
  )

describe('queued fleet status reports', () => {
  for (const fleet of [false, true]) {
    test(
      fleet ? 'an expired status report gives up quietly' : 'an unmarked link refuses a queued status report quietly',
      async () => {
        const { h } = await machine()
        const other = await machine()
        await fleetLink(h, other.h, { a: 'alpha', b: 'beta' })
        const svc = h.bridge.ctx.peers!
        const id = newPeerMessageId()
        const at = h.clock.now() - (fleet ? PEER_RETRY_HOURS * 3600_000 : 0)
        const report = { kind: 'fleet_status', job_states: [{ job: newFleetJobId(), state: 'unknown' }] }
        svc.ledger.queueQuiet({ id, peer: 'beta', at }, JSON.stringify(report), null)
        if (!fleet)
          h.bridge.ctx.config.update((c) => ({ ...c, peers: c.peers.map((p) => ({ ...p, fleet: undefined })) }))
        h.override = { status: 503 }
        const before = rowsOf(h)
        await svc.drain()
        expect(svc.ledger.outbox(id)?.state).toBe(fleet ? 'gave_up' : 'refused')
        expect(h.calls).toHaveLength(fleet ? 1 : 0)
        expect(rowsOf(h)).toEqual(before)
      },
    )
  }
})

describe('a sent job is followed to its answer', () => {
  test(
    'queued, then at the far side; the bridge asks, the far side reports, the lead sees running; the RESULT makes it answered',
    async () => {
      let a: Install | undefined
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({ peerTo: () => a, sessions: ['trip'] })
      a = A.h
      b = B.h
      await fleetLink(a, b, { a: 'alpha', b: 'beta' })
      const lead = A.sessions.trip as Bridge
      expect(await status(lead)).toBe('No fleet jobs sent.')
      const job = jobOf(await fsend(lead, { machine: 'beta', type: 'TASK', text: 'Build the thing.' }))
      const peers = a.bridge.ctx.peers!
      const queued = fleetStatusText(peers.follower, 'beta')
      expect(queued).toContain(`job ${job}`)
      expect(queued).toContain('queued')
      a.clock.advance(20_000) // past the real time the lead's session queued the TASK at
      await arrivals(B.sessions.trip as Bridge)
      await waitFor(() => outbox(a as Install)[0]?.state === 'sent', t(8000), 'the task was sent')
      // Reading the tool would request an immediate poll. Observe its state without moving the scheduled poll.
      expect(fleetStatusText(peers.follower, 'beta')).toContain('at far side')
      const due = peers.ledger.job(job, 'out')!.at + 5 * 60_000
      // Hold both clocks at the first poll while the signed request and its report travel over HTTP.
      b.clock.advance(due - b.clock.now())
      a.clock.advance(due - a.clock.now())
      await waitFor(() => statusFrames(b as Install).length === 1, t(8000), 'the far side got the ask')
      await waitFor(() => statusFrames(a as Install).length === 1, t(8000), 'the sender got the report')
      expect(await statusHas(lead, 'running')).toContain('running')
      // the ask was read-only: no row, no wake on the far machine's lead beyond the TASK itself
      expect((B.h.bridge.ctx.store.db.query('SELECT COUNT(*) AS n FROM fleet_jobs').get() as { n: number }).n).toBe(1)
      // the far side answers; the sender's lead sees the job answered
      const back = await fsend(B.sessions.trip as Bridge, { machine: 'alpha', type: 'RESULT', text: 'Built.' })
      expect(back.isError, text(back)).toBeFalsy()
      tick(b)
      await arrivals(lead)
      expect(await statusHas(lead, 'answered (RESULT)')).toContain('answered (RESULT)')
    },
    LONG,
  )

  test(
    'fleet_status asks for news at once, from the lead session: one frame reaches the far side before the 5 minutes are up, and a second call within 10 minutes asks nothing more',
    async () => {
      let a: Install | undefined
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({ peerTo: () => a, sessions: ['trip'] })
      a = A.h
      b = B.h
      await fleetLink(a, b, { a: 'alpha', b: 'beta' })
      const lead = A.sessions.trip as Bridge
      await fsend(lead, { machine: 'beta', type: 'TASK', text: 'Build the thing.' })
      a.clock.advance(20_000)
      await arrivals(B.sessions.trip as Bridge)
      await waitFor(() => outbox(a as Install)[0]?.state === 'sent', t(8000), 'the task was sent')
      await waitFor(
        () => a?.bridge.ctx.store.db.query('SELECT 1 FROM fleet_follow_peer').get() != null,
        t(8000),
        'the bridge follows the job',
      )
      expect(statusFrames(b as Install)).toHaveLength(0) // 5 minutes have not gone
      expect(await status(lead)).toContain('Asking beta for news now')
      await waitFor(() => statusFrames(b as Install).length === 1, t(8000), 'the far side got the ask')
      await waitFor(() => statusFrames(a as Install).length === 1, t(8000), 'the sender got the report')
      expect(await status(lead)).not.toContain('Asking beta') // within 10 minutes: no second ask
      expect(await statusHas(lead, 'running')).toContain('running')
      expect(statusFrames(b as Install)).toHaveLength(1)
    },
    LONG,
  )

  test(
    'fleet_status is for the fleet lead only, and a thread without the mark is refused',
    async () => {
      const A = await machine({ sessions: ['trip', 'garden'] })
      const r = await (A.sessions.garden as Bridge).callTool('fleet_status', {})
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('fleet lead')
    },
    LONG,
  )

  test(
    'a status request for a job this machine never held is answered unknown; over a link not marked fleet it is not answered at all',
    async () => {
      const A = await machine({})
      const B = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' }) // B calls A `alpha`
      const reports = (h: Install) =>
        h.bridge.ctx.store.db.query("SELECT body FROM peer_outbox WHERE body LIKE '%job_states%'").all() as Array<{
          body: string
        }>
      await deliver(B.h, 'alpha', {
        kind: 'fleet_status',
        jobs: [newFleetJobId()],
        text: 'job status?',
        label: undefined,
      })
      await waitFor(() => reports(B.h).length === 1, t(8000), 'the report was queued')
      expect(reports(B.h)[0]?.body).toContain('"state":"unknown"')
      // the owner unmarks the link on B: the same request now gets nothing
      B.h.bridge.ctx.config.update((c) => ({ ...c, peers: c.peers.map((p) => ({ ...p, fleet: undefined })) }))
      await deliver(B.h, 'alpha', {
        kind: 'fleet_status',
        jobs: [newFleetJobId()],
        text: 'job status?',
        label: undefined,
      })
      expect(reports(B.h)).toHaveLength(1)
    },
    LONG,
  )
})

describe('a machine that cannot report is given up on, quietly', () => {
  /** Two linked machines with one TASK sent and landed, the sender's follower about to ask. */
  async function sentJob(): Promise<{ a: Install; b: Install; job: string; lead: Bridge }> {
    let a: Install | undefined
    let b: Install | undefined
    const A = await machine({ peerTo: () => b, sessions: ['trip'] })
    const B = await machine({ peerTo: () => a, sessions: ['trip'] })
    a = A.h
    b = B.h
    await fleetLink(a, b, { a: 'alpha', b: 'beta' })
    const lead = A.sessions.trip as Bridge
    const job = jobOf(await fsend(lead, { machine: 'beta', type: 'TASK', text: 'Build the thing.' }))
    a.clock.advance(20_000)
    await arrivals(B.sessions.trip as Bridge)
    await waitFor(() => outbox(a as Install)[0]?.state === 'sent', t(8000), 'the task was sent')
    return { a, b, job, lead }
  }
  const peerRow = (h: Install) =>
    h.bridge.ctx.store.db.query('SELECT * FROM fleet_follow_peer').get() as {
      no_status: number
      unanswered: number
    } | null
  /** The gaps of the pace (5 min, 30 min, 3 h, 3 h): the clock moves one gap, the sender loop runs, the ask has gone out. */
  async function askThrice(a: Install, answer: number) {
    // The relay already returned 200 for the TASK. Count only calls made during the status polls.
    const firstAsk = a.calls.length
    for (const [i, gap] of [600_000, 31 * 60_000, 181 * 60_000].entries()) {
      a.clock.advance(gap)
      await waitFor(
        () => a.calls.slice(firstAsk).filter((c) => c.status === answer).length === i + 1,
        t(8000),
        `ask ${i + 1} went`,
      )
    }
  }
  const asksMade = (h: Install) => outbox(h).filter((r) => r.job === null).length

  test(
    'an older relay refuses the ask as bad_body: the owner is told nothing, and after 3 asks no more are made',
    async () => {
      const { a, lead } = await sentJob()
      a.override = { status: 400, body: JSON.stringify({ error: 'bad_body' }) }
      await askThrice(a, 400)
      a.clock.advance(181 * 60_000)
      await waitFor(() => peerRow(a)?.no_status === 1, t(8000), 'the machine is marked no_status')
      a.clock.advance(3 * 24 * 3600_000)
      await a.bridge.ctx.peers?.drain()
      expect(asksMade(a)).toBe(3)
      expect(a.calls.filter((c) => c.status === 400)).toHaveLength(3)
      expect(rowsOf(a).filter((x) => x.includes('refused a message'))).toEqual([]) // quiet: no owner notice
      // the TASK is still open: the follower did not fail it
      expect(await status(lead)).toContain('at far side')
    },
    LONG,
  )

  test(
    'an older bridge drops the ask without a word (the relay takes it): 3 asks, then no more, and a report that arrives later asks again',
    async () => {
      const { a, job } = await sentJob()
      a.override = { status: 200 }
      await askThrice(a, 200)
      a.clock.advance(181 * 60_000)
      await waitFor(() => peerRow(a)?.no_status === 1, t(8000), 'the machine is marked no_status')
      a.clock.advance(3 * 24 * 3600_000)
      await a.bridge.ctx.peers?.drain()
      expect(asksMade(a)).toBe(3)
      // it can speak after all (upgraded): a real report frame clears the mark
      a.override = null
      await deliver(a, 'beta', {
        kind: 'fleet_status',
        job_states: [{ job, state: 'held' }],
        text: 'job status',
        label: undefined,
      })
      await waitFor(() => peerRow(a)?.no_status === 0, t(8000), 'the report cleared the mark')
      a.clock.advance(181 * 60_000)
      await waitFor(() => asksMade(a) === 4, t(8000), 'it is asked again')
    },
    LONG,
  )
})
