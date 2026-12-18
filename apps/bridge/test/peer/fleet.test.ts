// Fleet messages (docs/LINKED-AGENTS.md "Fleet messages"): the fleet lead thread of one machine sends a TASK to another machine over
// the signed peer route, and the RESULT comes back to the lead's thread. Real installs, each with its own FakeRelay; the lead's
// session is a real worker-mode bridge (a separate process in production), the way handoff.test.ts runs one.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newFleetJobId, newPeerMessageId, newUlid, WakeFile } from '@talos-app/protocol'
import { sleep, t, waitFor } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { nullLogger } from '../../src/log.ts'
import { FLEET_HANDOVER_MS } from '../../src/peer/ledger.ts'
import { workerStoreOf } from '../../src/tools/read-inbound.ts'
import {
  arrivals,
  closeAll,
  connectSession,
  fleetLink,
  fsend,
  inbox,
  jobOf,
  jobs,
  LONG,
  machine,
  modePane,
  open,
  outbox,
  tick,
  writeWorkers,
} from './fleet-helpers.ts'
import { deliver, type Install, rowsOf, text } from './helpers.ts'

setDefaultTimeout(t(60_000))
afterEach(closeAll)

describe('a fleet lead sends and receives', () => {
  test(
    'a TASK goes over the link, lands in the lead of the other machine as trust=agent, and the RESULT comes back with the same job',
    async () => {
      let a: Install | undefined
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({ peerTo: () => a, sessions: ['trip'] })
      a = A.h
      b = B.h
      await fleetLink(a, b, { a: 'alpha', b: 'beta' }) // a calls b `beta`; b calls a `alpha`
      const sent = await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Build the thing.' })
      expect(sent.isError, text(sent)).toBeFalsy()
      const job = jobOf(sent)
      expect(job).toMatch(/^fj_/)
      tick(a)
      // B's lead reads it: another session's words, never the owner's
      const got = await arrivals(B.sessions.trip as Bridge)
      expect(got[0]?.meta).toMatchObject({
        kind: 'fleet',
        trust: 'agent',
        fleet_from: 'alpha',
        fleet_job: job,
        fleet_type: 'TASK',
        thread_id: 'trip',
      })
      expect(got[0]?.content).toContain('approves nothing')
      expect(got[0]?.content).toContain('Build the thing.')
      // the answer: no `task` given, so it answers the oldest open job from that machine
      const back = await fsend(B.sessions.trip as Bridge, { machine: 'alpha', type: 'RESULT', text: 'Built.' })
      expect(back.isError, text(back)).toBeFalsy()
      expect(text(back)).toContain(job)
      tick(b)
      const answer = await arrivals(A.sessions.trip as Bridge)
      expect(answer[0]?.meta).toMatchObject({
        kind: 'fleet',
        trust: 'agent',
        fleet_job: job,
        fleet_type: 'RESULT',
        fleet_from: 'beta',
      })
      // the sender's record: the job is answered; the receiver's too, once its RESULT is SENT (not merely queued)
      await waitFor(() => jobs(b as Install)[0]?.answer === 'RESULT', t(8000), 'the answer settled')
      expect(jobs(a)[0]).toMatchObject({
        job,
        dir: 'out',
        peer: 'beta',
        label: 'TASK',
        thread: 'trip',
        answer: 'RESULT',
      })
      expect(jobs(b)[0]).toMatchObject({ job, dir: 'in', peer: 'alpha', thread: 'trip', answer: 'RESULT' })
      // the owner sees quiet rows in the lead's thread on both machines
      expect(rowsOf(a, 'trip').some((r) => r.startsWith('Sent to beta (fleet TASK'))).toBe(true)
      expect(rowsOf(b, 'trip').some((r) => r.startsWith('From alpha (fleet TASK'))).toBe(true)
    },
    LONG,
  )

  test(
    'the job id is made on the sender, kept in the outbox row and in the signed body, and is the same on a retry',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({ sessions: ['trip'] })
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      B.h.relay.peers.refuse = { status: 503, error: 'unavailable' } // the first try fails
      const sent = await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Job one.' })
      const job = jobOf(sent)
      tick(A.h)
      await waitFor(() => A.h.calls.length === 1, t(8000), 'first try')
      const row = outbox(A.h)[0]
      expect(row?.job).toBe(job)
      expect(JSON.parse(row?.body ?? '{}')).toMatchObject({ kind: 'fleet', job, label: 'TASK' })
      B.h.relay.peers.refuse = null
      A.h.clock.advance(60_000)
      await waitFor(() => A.h.calls.length === 2, t(8000), 'the retry')
      expect(A.h.calls[1]?.id).toBe(A.h.calls[0]?.id as string) // the same message, the same job
      await waitFor(() => jobs(B.h).length === 1, t(8000), 'landed once')
      expect(jobs(B.h)[0]).toMatchObject({ job, dir: 'in', peer: 'alpha' })
    },
    LONG,
  )
})

describe('a fleet send that is cut tells the sender where', () => {
  test(
    'the answer lists the line and kind of each cut, never the cut text, and the outbox row holds the redacted text',
    async () => {
      const A = await machine({ sessions: ['trip'] })
      const B = await machine({ sessions: ['trip'] })
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const secret = 'abcd1234efgh5678ijkl9012'
      const sent = await fsend(A.sessions.trip as Bridge, {
        machine: 'beta',
        type: 'TASK',
        text: `Build the thing.\nuse API_TOKEN=${secret} for the call`,
      })
      expect(sent.isError, text(sent)).toBeFalsy()
      expect(text(sent)).toContain('1 item redacted: line 2 (token). Rephrase without them if they')
      expect(text(sent)).not.toContain(secret)
      const row = outbox(A.h)[0]
      expect(row?.body).not.toContain(secret)
      expect(row?.body).toContain('[redacted]')
    },
    LONG,
  )
})

describe('only the fleet lead may send', () => {
  test(
    'a thread session without the flag is refused with a plain line, and nothing is queued; so is the main session',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip', 'garden'] })
      const B = await machine({})
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const r = await fsend(A.sessions.garden as Bridge, { machine: 'beta', type: 'TASK', text: 'Let me in.' })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('fleet lead')
      const main = await A.h.bridge.callTool('fleet_send', { machine: 'beta', type: 'TASK', text: 'From main.' })
      expect(main.isError).toBe(true)
      expect(outbox(A.h)).toHaveLength(0)
      expect(jobs(A.h)).toHaveLength(0)
      // the flag is the owner's: turning it off makes the lead refused too, at the next call
      A.h.bridge.ctx.config.update((c) => ({
        ...c,
        threads: c.threads.map((x) =>
          x.id === 'trip'
            ? { ...x, session_opts: { ...x.session_opts, fleet_lead: false } as typeof x.session_opts }
            : x,
        ),
      }))
      const off = await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Not any more.' })
      expect(off.isError).toBe(true)
      expect(outbox(A.h)).toHaveLength(0)
    },
    LONG,
  )
})

describe('the fleet link class', () => {
  test(
    'fleet text to a link that is not fleet is refused at the sender, and nothing is queued',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({})
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' }, { a: true, b: true })
      // A's link to B is an ordinary linked-agent link
      A.h.bridge.ctx.config.update((c) => ({
        ...c,
        peers: c.peers.map((p) => (p.name === 'beta' ? { name: p.name, url: p.url, daily_cap: p.daily_cap } : p)),
      }))
      const r = await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Nope.' })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('not a fleet link')
      expect(outbox(A.h)).toHaveLength(0)
    },
    LONG,
  )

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

describe('two fleet machines answer at once', () => {
  test(
    'both answers land in the lead, and the lead can send on to either, which a plain peer_send would refuse',
    async () => {
      const A = await machine({ sessions: ['trip'] })
      const B = await machine({})
      const C = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'bee' })
      await fleetLink(A.h, C.h, { a: 'alpha', b: 'cee' })
      const lead = A.sessions.trip as Bridge
      const jobB = jobOf(await fsend(lead, { machine: 'bee', type: 'TASK', text: 'To bee.' }))
      const jobC = jobOf(await fsend(lead, { machine: 'cee', type: 'TASK', text: 'To cee.' }))
      // both machines answer at once: each frame arrives at A as it would from its own relay
      await Promise.all([
        deliver(A.h, 'bee', { kind: 'fleet', job: jobB, label: 'RESULT', text: 'bee done' }),
        deliver(A.h, 'cee', { kind: 'fleet', job: jobC, label: 'RESULT', text: 'cee done' }),
      ])
      const got = await inbox(lead)
      expect(got.map((m) => `${m.meta.fleet_from}:${m.meta.fleet_job}`).sort()).toEqual(
        [`bee:${jobB}`, `cee:${jobC}`].sort(),
      )
      // two linked agents have now written, which stops `peer_send` (docs/LINKED-AGENTS.md, the peer taint); fleet_send is not stopped
      const again = await fsend(lead, { machine: 'bee', type: 'TASK', text: 'More for bee.' })
      expect(again.isError, text(again)).toBeFalsy()
      const other = await fsend(lead, { machine: 'cee', type: 'TASK', text: 'More for cee.' })
      expect(other.isError, text(other)).toBeFalsy()
      expect(A.h.peerNotes()).toHaveLength(0) // none of it reached Main as outside text
    },
    LONG,
  )
})

describe('an arrival for a parked lead', () => {
  test(
    'the TASK wakes a parked lead when its launch ceiling fits the sender limit',
    async () => {
      const B = await machine({ sessions: ['trip'], state: 'parked' })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const wake = join(B.h.home, 'workers', 'trip', 'wake')
      expect(existsSync(wake)).toBe(false)
      const job = newFleetJobId()
      await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Wake up.' })
      expect(existsSync(wake)).toBe(true)
      expect(WakeFile.parse(JSON.parse(readFileSync(wake, 'utf8')))).toMatchObject({
        thread_id: 'trip',
        action: 'pointer',
      })
      writeWorkers(B.h.home, 'live')
      const lead = B.sessions.trip as Bridge
      lead.ctx.panes = modePane('auto')
      expect(await inbox(lead)).toHaveLength(0)
      lead.ctx.panes = modePane('default')
      expect((await inbox(lead))[0]?.meta.fleet_job).toBe(job)
      expect(jobs(B.h).find((j) => j.job === job)?.answer).toBeNull()
    },
    LONG,
  )
  test.each(['off', 'parked'])('an SDK lead that is %s accepts a TASK under its next launch ceiling', async (state) => {
    const B = await machine({})
    const A = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    B.h.bridge.ctx.config.update((c) => ({
      ...c,
      threads: c.threads.map((t) => (t.id === 'trip' ? { ...t, runtime: 'sdk' } : t)),
    }))
    const path = join(B.h.home, 'workers.json')
    const panes = JSON.parse(readFileSync(path, 'utf8'))
    const sdk = { ...panes.threads.trip, pane_pid: 0, runtime: 'sdk', state }
    writeFileSync(join(B.h.home, 'sdk-workers.json'), JSON.stringify({ v: 1, threads: { trip: sdk } }))
    const task = (job: string) =>
      deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Check.' })
    const conflict = newFleetJobId()
    await task(conflict)
    expect(jobs(B.h).find((j) => j.job === conflict)?.answer).toBe('BLOCK')
    delete panes.threads.trip
    writeFileSync(path, JSON.stringify(panes))
    const accepted = newFleetJobId()
    await task(accepted)
    expect(jobs(B.h).find((j) => j.job === accepted)?.answer).toBeNull()
    expect(existsSync(join(B.h.home, 'workers', 'trip', 'wake'))).toBe(true)
  })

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

describe('waiting for a fleet lead', () => {
  test(
    'a worker claim from an older lead keeps its job past the handover deadline',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      const frame = await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default' })
      const ctx = B.h.bridge.ctx
      expect(workerStoreOf(ctx).claim(frame.msg.id, 'worker:trip', B.h.clock.now())).toBe(true)
      expect(ctx.peers?.ledger.offerTasks('trip', B.h.clock.now())).toEqual([])
      B.h.clock.advance(FLEET_HANDOVER_MS)
      await ctx.peers?.drain()
      expect(ctx.peers?.ledger.nextHandoverDeadline()).toBeUndefined()
      expect(jobs(B.h)[0]?.answer).toBeNull()
      expect(
        (await fsend(B.sessions.trip as Bridge, { machine: 'alpha', task: job, type: 'RESULT', text: 'Done.' }))
          .isError,
      ).toBeFalsy()
    },
    LONG,
  )

  test(
    'a lead that dies after reading a fallback job leaves a BLOCK for its sender',
    async () => {
      const B = await machine({ state: 'failed' })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default' })
      writeWorkers(B.h.home, 'live')
      const lead = await connectSession(B.h, 'trip')
      expect((await inbox(lead))[0]?.meta.fleet_job).toBe(job)
      await lead.stop()
      writeWorkers(B.h.home, 'failed')
      B.h.bridge.router?.tick(() => {})
      expect(jobs(B.h)[0]?.answer).toBe('BLOCK')
      expect(outbox(B.h).filter((r) => JSON.parse(r.body).job === job)).toHaveLength(1)
    },
    LONG,
  )

  test(
    'a lead that connects after fallback reads the original job once across reconnects',
    async () => {
      const B = await machine({ state: 'failed' })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      const frame = await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job,
        label: 'TASK',
        mode_limit: 'default',
        text: 'Held for the lead.',
      })
      const fallback = B.h.notes.find((n) => n.meta.fleet_job === job)
      expect(fallback).toBeDefined()
      const otherJob = newFleetJobId()
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job: otherJob,
        label: 'TASK',
        mode_limit: 'default',
        text: 'Second job.',
      })
      writeWorkers(B.h.home, 'live')
      expect(await inbox(await connectSession(B.h, 'garden'))).toHaveLength(0)
      const lead = await connectSession(B.h, 'trip')
      const wake = WakeFile.parse(JSON.parse(readFileSync(join(B.h.home, 'workers', 'trip', 'wake'), 'utf8')))
      expect(wake.message_ids).toContain(frame.msg.id)
      const messages = await inbox(lead)
      expect(messages.map((n) => n.meta.fleet_job).sort()).toEqual([job, otherJob].sort())
      const original = messages.find((n) => n.meta.fleet_job === job)
      expect(original?.meta).toMatchObject({
        kind: 'fleet',
        trust: 'agent',
        fleet_job: job,
        message_id: frame.msg.id,
      })
      expect(original?.content).toContain('Held for the lead.')
      const liveJob = newFleetJobId()
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job: liveJob,
        label: 'TASK',
        mode_limit: 'default',
        text: 'Fresh job.',
      })
      expect((await inbox(lead)).map((n) => n.meta.fleet_job)).toEqual([liveJob])
      await lead.stop()
      expect(await inbox(await connectSession(B.h, 'trip'))).toHaveLength(0)
      B.h.clock.advance(30 * 60_000)
      await B.h.bridge.ctx.peers?.drain()
      expect(jobs(B.h).every((j) => j.answered_at === null)).toBe(true)
      expect(fallback?.content).toContain('Main cannot answer')
    },
    LONG,
  )

  test(
    'the bridge answers an unread job at 30 minutes and refuses a later RESULT',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({ peerTo: () => A.h, state: 'failed' })
      b = B.h
      await fleetLink(A.h, b, { a: 'alpha', b: 'beta' })
      const job = jobOf(await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Waiting.' }))
      tick(A.h)
      await waitFor(() => B.h.notes.some((n) => n.meta.fleet_job === job), t(8000), 'Main fallback')
      const window = `${FLEET_HANDOVER_MS / 60_000} minutes`
      expect(B.h.notes.find((n) => n.meta.fleet_job === job)?.content).toContain(`after ${window}`)
      const deadline = Number(jobs(b)[0]?.at) + FLEET_HANDOVER_MS
      A.h.clock.advance(deadline - A.h.clock.now())
      b.clock.advance(deadline - b.clock.now() - 1)
      expect(outbox(b)).toHaveLength(0)
      b.clock.advance(1)
      await waitFor(() => jobs(A.h)[0]?.answer === 'BLOCK', t(8000), 'sender closed on BLOCK')
      const block = (await inbox(A.sessions.trip as Bridge))[0]?.content
      expect(block).toContain(`within ${window}`)
      expect(block).toContain('the job was not run')
      writeWorkers(b.home, 'live')
      const late = await connectSession(b, 'trip')
      expect(await inbox(late)).toHaveLength(0)
      const result = await fsend(late, { machine: 'alpha', task: job, type: 'RESULT', text: 'Late.' })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('already answered (BLOCK)')
    },
    LONG,
  )
})

describe('exactly once', () => {
  test(
    'a TASK that waited at the relay while the receiver was down lands once after it restarts, and a replay of the frame lands nothing',
    async () => {
      let b: Install | undefined
      const A = await machine({ peerTo: () => b, sessions: ['trip'] })
      const B = await machine({})
      b = B.h
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      await B.h.bridge.stop() // the receiver's bridge is down; its relay still takes the message and holds it
      const job = jobOf(
        await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Held for you.' }),
      )
      tick(A.h)
      await waitFor(() => A.h.calls.length >= 1 && A.h.calls.at(-1)?.status === 200, t(8000), 'the relay took it')
      const landed: string[] = []
      const routed = () =>
        (
          again.ctx.store.db.query("SELECT COUNT(*) AS n FROM worker_routes WHERE thread_id = 'trip'").get() as {
            n: number
          }
        ).n
      const handedOver = () => landed.length + routed()
      const again = await Bridge.create({
        env: loadEnv({ TALOS_APP_HOME: B.h.home, TALOS_APP_RELAY_URL: B.h.relay.httpUrl, TALOS_APP_BRIDGE: '1' }),
        logger: nullLogger,
        peers: { secrets: B.h.secrets, clock: B.h.clock },
      })
      again.ctx.panes = modePane('default')
      open.push(again)
      again.setEmit(async (n) => {
        if (n.meta.kind === 'fleet') landed.push(n.meta.fleet_job as string)
      })
      again.start()
      await waitFor(() => handedOver() === 1, t(8000), 'landed after the restart')
      // the relay redelivers the same message under a fresh frame id: consumed, handed over no more
      const first = B.h.relay.frames.find((f) => f.direction === 'to_bridge' && f.raw.type === 'peer.message')
        ?.raw as Record<string, unknown>
      const replay = B.h.relay.sendToBridge({ ...first, id: newUlid(), ts: new Date().toISOString() })
      await B.h.relay.expectFrame('ack', (x) => x.ref === replay.id && x.stage === 'consumed', {
        direction: 'from_bridge',
      })
      await sleep(t(200)) // timing-ok: negative window, from the replay's consumed ack: a second hand-over would have come before it
      expect(handedOver()).toBe(1)
      expect(again.ctx.store.db.query('SELECT COUNT(*) AS n FROM fleet_jobs WHERE job = ?').get(job)).toEqual({ n: 1 })
    },
    LONG,
  )

  test(
    'a TASK sent again with the same job id (a new message) is one job, and the second is not handed to the lead',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      const job = newFleetJobId()
      await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Once.' })
      await deliver(B.h, 'alpha', {
        kind: 'fleet',
        job,
        label: 'TASK',
        mode_limit: 'default',
        text: 'Once.',
        id: newPeerMessageId(),
      })
      expect(jobs(B.h)).toHaveLength(1)
      const got = await inbox(B.sessions.trip as Bridge)
      expect(got).toHaveLength(1)
      expect(got[0]?.meta.fleet_job).toBe(job)
    },
    LONG,
  )

  test(
    'a job id another machine already used is not taken from it by a second machine',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      const C = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      await fleetLink(C.h, B.h, { a: 'gamma', b: 'beta2' })
      const job = newFleetJobId()
      await deliver(B.h, 'alpha', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Mine.' })
      await deliver(B.h, 'gamma', { kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Stolen.' })
      expect(jobs(B.h)).toHaveLength(1)
      expect(jobs(B.h)[0]).toMatchObject({ job, peer: 'alpha' })
      expect(await inbox(B.sessions.trip as Bridge)).toHaveLength(1)
    },
    LONG,
  )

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

  test('an open TASK replay that can no longer land closes with one BLOCK', async () => {
    const B = await machine({ sessions: ['trip'] })
    const A = await machine({})
    await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
    const job = newFleetJobId()
    const id = newPeerMessageId()
    const ledger = B.h.bridge.ctx.peers!.ledger
    const at = Date.now()
    ledger.record({ id, peer: 'alpha', dir: 'in', label: 'TASK', chain: 0, in_reply_to: null, at })
    const msg = { id, kind: 'fleet', job, label: 'TASK', mode_limit: 'default', text: 'Still owed.' }
    // The receiver stopped after persisting the notification but before emitting it.
    expect(
      ledger.holdTask(
        { job, dir: 'in', peer: 'alpha', msg_id: id, thread: 'trip', label: 'TASK', at },
        { content: msg.text, meta: { fleet_job: job, message_id: id } },
        msg.mode_limit,
        false,
      ),
    ).toBe(true)
    delete B.h.bridge.ctx.panes
    await deliver(B.h, 'alpha', msg)
    expect(ledger.job(job, 'in')?.answer).toBe('BLOCK')
    expect(JSON.parse(outbox(B.h)[0]?.body ?? '{}')).toMatchObject({ job, label: 'BLOCK', in_reply_to: id })
    // Simulate a stop after the BLOCK transaction but before the inbound frame was marked emitted.
    B.h.bridge.ctx.store.db.query('UPDATE peer_messages SET emitted = 0 WHERE id = ?').run(id)
    B.h.bridge.ctx.panes = modePane('default')
    await deliver(B.h, 'alpha', msg)
    expect(await inbox(B.sessions.trip as Bridge)).toHaveLength(0)
    expect(ledger.nextHandoverDeadline()).toBeUndefined()
    B.h.clock.advance(FLEET_HANDOVER_MS)
    await B.h.bridge.ctx.peers!.drain()
    expect(outbox(B.h)).toHaveLength(1)
  })

  test(
    'a replay after recording the answer posts no rejection or duplicate arrival',
    async () => {
      const A = await machine({ sessions: ['trip'] })
      const B = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      expect(rowsOf(A.h)).toContain('Linked peer added: beta')
      expect(rowsOf(A.h)).toContain('Peer inbox created: beta')
      const job = jobOf(await fsend(A.sessions.trip as Bridge, { machine: 'beta', type: 'TASK', text: 'Work.' }))
      const answer = { kind: 'fleet', job, label: 'RESULT', text: 'Done.', id: newPeerMessageId() }
      await deliver(A.h, 'beta', answer)
      // A stop between answerJob and markEmitted leaves this exact replay window.
      A.h.bridge.ctx.store.db.query('UPDATE peer_messages SET emitted = 0 WHERE id = ?').run(answer.id)
      const before = [rowsOf(A.h), rowsOf(A.h, 'trip')]
      await deliver(A.h, 'beta', answer)
      expect([rowsOf(A.h), rowsOf(A.h, 'trip')]).toEqual(before)
      await deliver(A.h, 'beta', { ...answer, id: newPeerMessageId() })
      expect(rowsOf(A.h).some((r) => r.includes('already has an answer'))).toBe(true)
    },
    LONG,
  )

  test(
    'a RESULT for a job this machine never sent is dropped',
    async () => {
      const B = await machine({ sessions: ['trip'] })
      const A = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' })
      await deliver(B.h, 'alpha', { kind: 'fleet', job: newFleetJobId(), label: 'RESULT', text: 'Unasked.' })
      expect(await inbox(B.sessions.trip as Bridge)).toHaveLength(0)
      expect(rowsOf(B.h).some((r) => r.includes('did not send it'))).toBe(true)
    },
    LONG,
  )
})
