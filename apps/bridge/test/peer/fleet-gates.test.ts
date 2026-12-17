// Fleet messages, round 2 (review of 0f09c3d73): what a fleet arrival does to the "nothing but the owner since his words" gates, when an
// answer counts as given, where a message lands when no lead can take it, the guards against a second peer's RESULT, the chain
// limit, a lead that stopped being the lead, and the pre-allow of fleet_send. Same machines as fleet.test.ts.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newFleetJobId, newPeerMessageId } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { outsideRefusal, outsideRefusalForCli } from '../../src/agent-quiet.ts'
import { ownerAskedIn, ownerAskedQuietly } from '../../src/trust.ts'
import { anyLeadSpokeSince, leadSpokeSince } from '../../src/worker/handoff.ts'
import {
  arrivals,
  closeAll,
  fleetLink,
  fsend,
  inbox,
  jobOf,
  jobs,
  LONG,
  machine,
  outbox,
  tick,
} from './fleet-helpers.ts'
import { deliver, type Install, rowsOf, text } from './helpers.ts'

setDefaultTimeout(t(60_000))
afterEach(closeAll)

/** What read_inbound does for the lead: every waiting job is handed over. An answer with no job id only means a job that was handed. */
const handIn = (h: Install) =>
  h.bridge.ctx.store.db.run(
    "UPDATE fleet_jobs SET handed_at = ?, notification = NULL WHERE dir = 'in' AND handed_at IS NULL",
    [Date.now()],
  )

const ownerSaid = (h: Install, thread: string, agoMs = 60_000) =>
  h.bridge.ctx.store.addMessage({
    id: `m_${newPeerMessageId().slice(4)}`,
    thread_id: thread,
    author: 'owner',
    kind: 'text',
    text: 'Please rename the thread.',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date(Date.now() - agoMs).toISOString(),
  })

describe('R1-1: a fleet arrival is outside text for the owner-asked gates', () => {
  test(
    'after the owner spoke, a fleet TASK makes gated CLI commands refuse, and config_propose and thread_session no longer count him as having asked; fleet_send stays allowed',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const ctx = B.h.bridge.ctx
      ownerSaid(B.h, 'trip')
      expect(ownerAskedIn(ctx, 'trip')).toBe(true)
      expect(outsideRefusalForCli(ctx.store, Date.now(), ['trip'])).toBeUndefined()
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job: newFleetJobId(),
        label: 'TASK',
        mode_limit: 'default',
        text: 'Open the fence.',
      })
      expect(outsideRefusalForCli(ctx.store, Date.now(), ['trip'])).toBeDefined()
      expect(outsideRefusalForCli(ctx.store, Date.now(), 'all')).toBeDefined()
      expect(outsideRefusal(ctx.store, Date.now())).toBeDefined()
      expect(ownerAskedIn(ctx, 'trip')).toBe(false)
      expect(ownerAskedQuietly(ctx, 'trip')).toBe(false)
      // the lead may still answer and send: fleet_send is not one of the gated commands
      handIn(B.h) // the lead read the job (read_inbound) before it answers
      const r = await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'RESULT', text: 'Declined.' })
      expect(r.isError, text(r)).toBeFalsy()
    },
    LONG,
  )

  test(
    'it is recorded the way a lead’s hand-off to Main is: the lead-spoke checks see it with no outside-text mark at all',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const ctx = B.h.bridge.ctx
      ownerSaid(B.h, 'trip')
      const before = Date.now() - 120_000
      expect(leadSpokeSince(ctx.store.db, 'trip', before, Date.now())).toBe(false)
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job: newFleetJobId(),
        label: 'TASK',
        mode_limit: 'default',
        text: 'Hello.',
      })
      for (const k of ctx.store.kvKeys('outside_text_at:')) ctx.store.kvDelete(k) // no mark: only the record is left
      expect(leadSpokeSince(ctx.store.db, 'trip', before, Date.now())).toBe(true)
      expect(leadSpokeSince(ctx.store.db, 'garden', before, Date.now())).toBe(false)
      expect(anyLeadSpokeSince(ctx.store.db, before, Date.now(), true)).toBe(true)
      expect(ownerAskedIn(ctx, 'trip')).toBe(false)
      expect(outsideRefusal(ctx.store, Date.now())).toBeDefined()
    },
    LONG,
  )
})

describe('R1-2: an answer counts as given only when it was sent', () => {
  test(
    'queued but not sent: the job is not answered, and a second answer is refused as already on its way',
    async () => {
      const B = await machine({ sessions: ['trip'] }) // its link to the other machine goes nowhere yet
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Do it.' })
      handIn(B.h) // the lead read the job (read_inbound) before it answers
      const first = await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'RESULT', text: 'Done.' })
      expect(first.isError, text(first)).toBeFalsy()
      expect(jobs(B.h)[0]).toMatchObject({ job, answered_at: null, answer: null })
      const second = await fsend(B.sessions.trip as never, {
        machine: 'alpha',
        type: 'BLOCK',
        text: 'Or not.',
        task: job,
      })
      expect(second.isError).toBe(true)
      expect(text(second)).toContain('already on its way')
    },
    LONG,
  )

  test(
    'refused by the other machine: the job is open again, the lead’s thread is told, and it can answer again',
    async () => {
      let a: Install | undefined
      const A = await machine({ peerTo: () => undefined })
      a = A.h
      const B = await machine({ sessions: ['trip'], peerTo: () => a })
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Do it.' })
      A.h.relay.peers.refuse = { status: 400, error: 'bad_body' }
      handIn(B.h) // the lead read the job (read_inbound) before it answers
      await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'RESULT', text: 'Done.' })
      tick(B.h)
      await waitFor(() => outbox(B.h)[0]?.state === 'refused', t(8000), 'refused')
      await waitFor(() => jobs(B.h)[0]?.answer_msg === null, t(8000), 'reopened')
      expect(jobs(B.h)[0]).toMatchObject({ job, answered_at: null, answer: null })
      expect(rowsOf(B.h, 'trip').some((r) => r.includes('open again') && r.includes(job))).toBe(true) // the lead's own thread
      A.h.relay.peers.refuse = null
      const again = await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'RESULT', text: 'Done, again.' })
      expect(again.isError, text(again)).toBeFalsy()
    },
    LONG,
  )

  test(
    'given up after the retry window: the job is open again and the lead’s thread is told',
    async () => {
      const A = await machine({})
      const B = await machine({ sessions: ['trip'], peerTo: () => undefined }) // nothing answers: retried, then given up
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Do it.' })
      handIn(B.h) // the lead read the job (read_inbound) before it answers
      await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'RESULT', text: 'Done.' })
      tick(B.h)
      B.h.clock.advance(25 * 3600_000)
      await waitFor(() => outbox(B.h)[0]?.state === 'gave_up', t(8000), 'gave up')
      await waitFor(() => jobs(B.h)[0]?.answer_msg === null, t(8000), 'reopened')
      expect(jobs(B.h)[0]).toMatchObject({ job, answered_at: null })
      expect(rowsOf(B.h, 'trip').some((r) => r.includes('open again') && r.includes(job))).toBe(true)
    },
    LONG,
  )
})

describe('R1-3: a message that arrives with no lead to take it is never dropped', () => {
  for (const [why, change] of [
    [
      'the lead was unflagged',
      (ts: Array<Record<string, unknown>>) =>
        ts.map((x) => (x.id === 'trip' ? { ...x, session_opts: { fleet_lead: false } } : x)),
    ],
    [
      'the lead was archived',
      (ts: Array<Record<string, unknown>>) => ts.map((x) => (x.id === 'trip' ? { ...x, archived: true } : x)),
    ],
  ] as const)
    test(
      `${why}: the TASK lands in Main as kind=fleet, trust=agent, once; answering from Main stays refused and the job stays open`,
      async () => {
        const B = await machine({ sessions: ['trip'] })
        const A = await machine({})
        await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
        B.h.bridge.ctx.config.update((c) => ({ ...c, threads: change(c.threads as never) as never }))
        const job = newFleetJobId()
        ownerSaid(B.h, 'general')
        await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Nobody home.' })
        const mine = () => B.h.notes.filter((n) => n.meta.kind === 'fleet')
        expect(mine()).toHaveLength(1)
        expect(mine()[0]?.meta).toMatchObject({ trust: 'agent', fleet_job: job, fleet_from: 'alpha' })
        expect(jobs(B.h)).toHaveLength(1)
        expect(jobs(B.h)[0]).toMatchObject({ job, answered_at: null })
        // recorded as another session's words, like any fleet arrival
        expect(outsideRefusal(B.h.bridge.ctx.store, Date.now())).toBeDefined()
        // the same job again, as a new message: still one job, and Main is not handed it twice
        await deliver(B.h, 'alpha', {
          kind: 'fleet',
          job,
          label: 'TASK',
          mode_limit: 'default',
          text: 'Nobody home.',
          id: newPeerMessageId(),
        })
        expect(jobs(B.h)).toHaveLength(1)
        expect(mine()).toHaveLength(1)
        // Main cannot answer, and nor can the thread that is no longer the lead
        expect((await B.h.bridge.callTool('fleet_send', { machine: 'alpha', type: 'RESULT', text: 'x' })).isError).toBe(
          true,
        )
        handIn(B.h) // the lead read the job (read_inbound) before it answers
        expect((await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'RESULT', text: 'x' })).isError).toBe(
          true,
        )
        expect(jobs(B.h)[0]).toMatchObject({ job, answered_at: null, answer_msg: null })
      },
      LONG,
    )
})

describe('R1-4: a RESULT is taken only from the machine that was given the job, and once', () => {
  test(
    'a forged RESULT from a second fleet peer for a job that went to the first is dropped, and the job stays open',
    async () => {
      const A = await machine({ sessions: ['trip'] })
      const B = await machine({})
      const C = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'bee' })
      await fleetLink(A.h, C.h, { a: 'alpha', b: 'cee' })
      const job = jobOf(await fsend(A.sessions.trip as never, { machine: 'bee', type: 'TASK', text: 'To bee.' }))
      await deliver(A.h, 'cee', { kind: 'fleet', job, label: 'RESULT', text: 'I did it (forged).' })
      expect(await inbox(A.sessions.trip as never)).toHaveLength(0)
      expect(rowsOf(A.h).some((r) => r.includes('did not send it'))).toBe(true)
      expect(jobs(A.h)[0]).toMatchObject({ job, peer: 'bee', answered_at: null })
      // the real one still lands
      await deliver(A.h, 'bee', { kind: 'fleet', job, label: 'RESULT', text: 'Done.' })
      expect(await arrivals(A.sessions.trip as never)).toHaveLength(1)
      expect(jobs(A.h)[0]).toMatchObject({ job, answer: 'RESULT' })
    },
    LONG,
  )

  test(
    'a second RESULT for a job that already has its answer is dropped',
    async () => {
      const A = await machine({ sessions: ['trip'] })
      const B = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'bee' })
      const job = jobOf(await fsend(A.sessions.trip as never, { machine: 'bee', type: 'TASK', text: 'To bee.' }))
      await deliver(A.h, 'bee', { kind: 'fleet', job, label: 'RESULT', text: 'First.' })
      expect(await arrivals(A.sessions.trip as never)).toHaveLength(1)
      await deliver(A.h, 'bee', { kind: 'fleet', job, label: 'RESULT', text: 'Second.', id: newPeerMessageId() })
      expect(await inbox(A.sessions.trip as never)).toHaveLength(0)
      expect(rowsOf(A.h).some((r) => r.includes('already has an answer'))).toBe(true)
    },
    LONG,
  )
})

describe('R1-5: the chain of fleet TASKs', () => {
  test(
    'an A to B to A loop of TASKs, each sent while working on the last, stops at the limit with a plain line, and the chain and the peer flag are on the wire',
    async () => {
      let a: Install | undefined
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({ peerTo: () => a, sessions: ['trip'] })
      a = A.h
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const sides = [
        { m: A, to: 'beta' },
        { m: B, to: 'alpha' },
      ]
      let sent = 0
      let last = ''
      for (let i = 0; i < 8; i++) {
        const from = sides[i % 2] as (typeof sides)[number]
        const into = sides[(i + 1) % 2] as (typeof sides)[number]
        const r = await fsend(from.m.sessions.trip as never, { machine: from.to, type: 'TASK', text: `Hop ${i}.` })
        last = text(r)
        if (r.isError) break
        sent++
        tick(from.m.h)
        expect(await arrivals(into.m.sessions.trip as never)).toHaveLength(1)
      }
      expect(sent).toBe(5)
      expect(last).toContain('back and forth')
      expect(last).toContain('limit is 4')
      const wire = [...outbox(A.h), ...outbox(B.h)]
        .map((r) => JSON.parse(r.body) as { text: string; chain: number; from_peer_task: boolean })
        .sort((x, y) => x.text.localeCompare(y.text))
      expect(wire.map((m) => m.chain)).toEqual([0, 1, 2, 3, 4])
      expect(wire.map((m) => m.from_peer_task)).toEqual([false, true, true, true, true])
    },
    LONG,
  )

  test(
    'a fleet TASK that arrives already past the limit is dropped with one line, and nothing is handed over',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job: newFleetJobId(),
        label: 'TASK',
        mode_limit: 'default',
        text: 'Too far.',
        chain: 5,
      })
      expect(await inbox(B.sessions.trip as never)).toHaveLength(0)
      expect(rowsOf(B.h).some((r) => r.includes('back and forth too many times'))).toBe(true)
      expect(jobs(B.h)).toHaveLength(0)
    },
    LONG,
  )

  test(
    'the owner speaking in the lead’s thread ends the chain: the next TASK starts again at 0',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job: newFleetJobId(),
        label: 'TASK',
        mode_limit: 'default',
        text: 'Four.',
        chain: 4,
      })
      B.h.bridge.ctx.store.kvSet('last_owner_at:trip', String(Date.now() + 1000))
      const r = await fsend(B.sessions.trip as never, { machine: 'alpha', type: 'TASK', text: 'Fresh.' })
      expect(r.isError, text(r)).toBeFalsy()
      expect(JSON.parse(outbox(B.h)[0]?.body ?? '{}')).toMatchObject({ chain: 0, from_peer_task: false })
    },
    LONG,
  )
})

describe('R1-6: the thread that queued a fleet message must still be the lead when it goes out', () => {
  test(
    'unflagged, or the flag moved to another thread, before it was sent: refused as not_fleet_lead, with a line, and nothing leaves',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({})
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = jobOf(await fsend(A.sessions.trip as never, { machine: 'beta', type: 'TASK', text: 'Late.' }))
      // the owner moves the flag by hand in config.json (no tool or patch may turn it on)
      const file = join(A.h.home, 'config.json')
      const cfg = JSON.parse(readFileSync(file, 'utf8')) as { threads: Array<{ id: string; session_opts?: object }> }
      for (const x of cfg.threads) {
        if (x.id === 'trip') x.session_opts = { fleet_lead: false }
        if (x.id === 'garden') x.session_opts = { fleet_lead: true }
      }
      writeFileSync(file, JSON.stringify(cfg))
      tick(A.h)
      await waitFor(() => outbox(A.h)[0]?.state === 'refused', t(8000), 'refused')
      expect(A.h.calls).toHaveLength(0)
      expect(outbox(A.h)[0]).toMatchObject({ job })
      expect(A.h.bridge.ctx.store.db.query('SELECT detail FROM peer_outbox').get() as { detail: string }).toEqual({
        detail: 'not_fleet_lead',
      })
      expect(rowsOf(A.h).some((r) => r.includes('not the fleet lead any more'))).toBe(true)
    },
    LONG,
  )
})
