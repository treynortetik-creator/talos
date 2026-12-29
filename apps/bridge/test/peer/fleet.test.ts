// Fleet messages (docs/LINKED-AGENTS.md "Fleet messages"): the fleet lead thread of one machine sends a TASK to another machine over
// the signed peer route, and the RESULT comes back to the lead's thread. Real installs, each with its own FakeRelay; the lead's
// session is a real worker-mode bridge (a separate process in production), the way handoff.test.ts runs one.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { newFleetJobId, newPeerMessageId } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import type { Bridge } from '../../src/bridge.ts'
import { closeAll, fleetLink, fsend, inbox, jobs, LONG, machine, outbox, tick } from './fleet-helpers.ts'
import { deliver, type Install, rowsOf, text } from './helpers.ts'

setDefaultTimeout(t(60_000))
afterEach(closeAll)

test(
  'only a marked fleet lead can queue a TASK',
  async () => {
    const A = await machine({ sessions: ['trip', 'garden'] })
    const B = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    const task = { machine: 'beta', type: 'TASK', text: 'Check.' }
    const r = await fsend(A.sessions.garden as Bridge, task)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('fleet lead')
    expect((await fsend(A.h.bridge, task)).isError).toBe(true)
    A.h.bridge.ctx.config.update((c) => ({
      ...c,
      threads: c.threads.map((x) =>
        x.id === 'trip' ? { ...x, session_opts: { ...x.session_opts, fleet_lead: false } as typeof x.session_opts } : x,
      ),
    }))
    expect((await fsend(A.sessions.trip as Bridge, task)).isError).toBe(true)
    expect(outbox(A.h)).toHaveLength(0)
    expect(jobs(A.h)).toHaveLength(0)
  },
  LONG,
)

describe('the fleet link class', () => {
  test(
    'a link the owner unmarked while a fleet message waited: the message is refused, not sent',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({})
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Late.' })
      A.h.bridge.ctx.config.update((c) => ({
        ...c,
        peers: c.peers.map((p) => (p.name === 'beta' ? { name: p.name, url: p.url, daily_cap: p.daily_cap } : p)),
      }))
      tick(A.h)
      await waitFor(() => outbox(A.h)[0]?.state === 'refused', t(8000), 'refused')
      expect(A.h.calls).toHaveLength(0)
    },
    LONG,
  )

  test(
    'a fleet message that arrives over a link this machine did not mark fleet is dropped with one line, and reaches no thread',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({ sessions: ['trip'] })
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' }, { a: true, b: false }) // B did not mark its link to A
      await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Over the line.' })
      tick(A.h)
      await waitFor(
        () => rowsOf(B.h).some((r) => r.includes('not marked as a fleet link')),
        t(8000),
        'the dropped line',
      )
      expect(await inbox(B.sessions.trip as Bridge)).toHaveLength(0)
      expect(B.h.notes.filter((n) => n.meta.kind === 'fleet')).toHaveLength(0)
      expect(jobs(B.h)).toHaveLength(0)
    },
    LONG,
  )
})

describe('an arrival for a parked lead', () => {
  test('a narrow TASK cannot wake a parked lead with a wider launch ceiling', async () => {
    const B = await machine({ sessions: ['trip'], state: 'parked', mode: 'auto' })
    const A = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    const job = newFleetJobId()
    await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Check.' })
    expect(existsSync(join(B.h.home, 'workers', 'trip', 'wake'))).toBe(false)
    expect(jobs(B.h).find((j) => j.job === job)?.answer).toBe('BLOCK')
  })
})

describe('exactly once', () => {
  test(
    'a TASK recorded just before a stop, before it was handed over, is handed over when its message comes again',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      const msg = newPeerMessageId()
      const ledger = B.h.bridge.ctx.peers?.ledger
      ledger?.record({ id: msg, peer: 'alpha', dir: 'in', label: 'TASK', chain: 0, in_reply_to: null, at: Date.now() })
      ledger?.openJob({ job, dir: 'in', peer: 'alpha', msg_id: msg, thread: 'trip', label: 'TASK', at: Date.now() })
      // the same message arrives (not yet emitted)
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job,
        label: 'TASK',
        mode_limit: 'default',
        text: 'Still owed.',
        id: msg,
      })
      expect(await inbox(B.sessions.trip as Bridge)).toHaveLength(1)
    },
    LONG,
  )
})
