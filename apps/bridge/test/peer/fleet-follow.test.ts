// The follower over real links: two installs, each with its own relay; the sender's lead calls `fleet_status` while its bridge
// asks the other machine about the job (one `fleet_status` frame each way) and the answer finally lands. See fleet-follower.test.ts
// for the follower's rules on their own.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { newFleetJobId } from '@talos-app/protocol'
import { sleep, t, waitFor } from '@talos-app/testkit'
import type { Bridge } from '../../src/bridge.ts'
import { fleetStatusText } from '../../src/peer/fleet-follower.ts'
import { arrivals, closeAll, fleetLink, fsend, jobOf, LONG, machine, outbox, tick } from './fleet-helpers.ts'
import { deliver, type Install, text } from './helpers.ts'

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
