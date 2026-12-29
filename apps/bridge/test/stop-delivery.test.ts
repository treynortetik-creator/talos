import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newId, runText } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { statusFrame } from '../src/frames-out.ts'
import { pgidOf } from '../src/hub/server.ts'
import { MAIN_LANE } from '../src/inbound-lanes.ts'
import { createLogger } from '../src/log.ts'
import type { Notification } from '../src/notify.ts'
import { BridgeStopping } from '../src/stopping.ts'
import { withTrip, writeTrip } from './dedicated-trip.ts'
import { HARNESS_START_MS, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// the waits of one test (the harness start, the held message, the restart, the result) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
const later: Bridge[] = []
const open: Array<() => void> = []
afterEach(async () => {
  for (const o of open.splice(0)) o()
  for (const b of later.splice(0)) await b.stop()
  await h?.stop()
  h = undefined
})

async function setup(stopDelay?: () => Promise<void>) {
  const main = realpathSync(mkdtempSync(join(tmpdir(), 'main-')))
  const worker = realpathSync(mkdtempSync(join(tmpdir(), 'worker-')))
  const home = mkdtempSync(join(tmpdir(), 'talos-stop-home-'))
  writeTrip(home, { cwd: worker })
  h = await startHarness({
    home,
    bridge: {
      agentDir: main,
      ...(stopDelay && { stopDelay }),
    },
    config: withTrip,
  })
  return { hh: h, main, worker }
}

/** The next bridge on the same home, as a restart starts it. It delivers into `notes`. */
async function restart(hh: Harness, main: string) {
  const notes: Notification[] = []
  const b = await Bridge.create({
    env: loadEnv({ TALOS_APP_HOME: hh.home, TALOS_APP_RELAY_URL: hh.relay.httpUrl, TALOS_APP_BRIDGE: '1' }),
    logger: createLogger(null, 'error', () => {}), // its own: a tap is stored on the logger
    inbound: { settleMs: 20, maxSettleMs: 200 },
    agentDir: main,
  })
  later.push(b)
  b.setEmit(async (x) => {
    notes.push(x)
  })
  b.start()
  return { b, notes }
}

const acksFor = (hh: Harness, frameId: string, stage: string) =>
  hh.relay.rec.frames.filter(
    (r) => r.direction === 'from_bridge' && r.raw.type === 'ack' && r.raw.ref === frameId && r.raw.stage === stage,
  )
const receiptsFor = (hh: Harness, messageId: string) =>
  hh.relay.rec.frames.filter(
    (r) => r.direction === 'from_bridge' && r.raw.type === 'receipt' && r.raw.message_id === messageId,
  )

/**
 * Everything the bridge had queued has run, and everything it sent for that has reached the relay: the inbound queue and lanes
 * are idle, and a marker frame sent after them has been recorded (the socket keeps its order, so what came before it is in).
 */
let flushes = 0
async function settled(hh: Harness) {
  await hh.bridge.inbound?.idle()
  const label = `flush-${flushes++}`
  hh.bridge.ctx.transport.sendEphemeral(statusFrame(Date.now(), 'general', 'idle', label))
  await waitFor(
    () =>
      hh.relay.rec.frames.some(
        (r) => r.direction === 'from_bridge' && r.raw.type === 'status' && r.raw.label === label,
      ),
    4000,
    'the marker frame',
  )
}

/** What the old bridge did about one message: nothing the relay or the agent could take for "consumed". */
function expectUntouched(hh: Harness, sent: { id: string; client_msg_id: unknown }, storeOpen = true) {
  expect(hh.notes).toHaveLength(0)
  if (storeOpen) expect(hh.bridge.ctx.store.hasSeen(sent.client_msg_id as string)).toBe(false)
  expect(acksFor(hh, sent.id, 'consumed')).toHaveLength(0)
  expect(receiptsFor(hh, sent.client_msg_id as string).filter((r) => r.raw.state === 'delivered')).toHaveLength(0)
}

/** The relay gave the new bridge the message once, and it was consumed once. */
async function expectDeliveredOnce(
  hh: Harness,
  b: Bridge,
  notes: Notification[],
  sent: { id: string; client_msg_id: unknown },
) {
  const id = sent.client_msg_id as string
  await waitFor(() => notes.some((x) => x.meta.message_id === id), 8000, 'the replayed message')
  await b.inbound?.idle()
  expect(notes.filter((x) => x.meta.message_id === id)).toHaveLength(1)
  await waitFor(() => acksFor(hh, sent.id, 'consumed').length > 0, 4000, 'the consumed ack of the new bridge')
  expect(hh.notes).toHaveLength(0) // and the old one never did
}

/** A thread session's own bridge (worker mode) for 'trip', connected to main's hub: what a parked session's process runs. */
async function startWorkerBridge(hh: Harness): Promise<Bridge> {
  await waitFor(() => existsSync(join(hh.home, 'run', 'hub.sock')), 8000, 'the hub socket')
  const nonce = 'test-nonce-0123456789abcdef'
  writeTrip(hh.home, { pane_pid: pgidOf(process.pid), restarts: [] })
  mkdirSync(join(hh.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(hh.home, 'workers', 'trip', 'nonce'), nonce)
  const worker = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: hh.home,
      TALOS_APP_RELAY_URL: hh.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: 'trip',
      TALOS_APP_WORKER_NONCE: nonce,
    }),
    logger: createLogger(null, 'error', () => {}), // its own: a tap is stored on the logger
  })
  later.push(worker)
  expect(await worker.startWorker()).toBe(true)
  return worker
}

describe('a bridge that is stopping hands nothing over', () => {
  test(
    'main restart (a slow stop): a message let go during it is not handed over, and the restart gets it once',
    async () => {
      const stop = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      open.push(stop.resolve, held.resolve)
      const { hh, main } = await setup(() => stop.promise)
      const lanes = hh.bridge.inbound?.lanes
      if (!lanes) throw new Error('no lanes')
      void lanes.run([MAIN_LANE], () => held.promise)
      const run = lanes.run.bind(lanes)
      let queued = false
      lanes.run = (keys, fn) => {
        if (keys.includes(MAIN_LANE)) queued = true
        return run(keys, fn)
      }
      const sent = await hh.app.sendMessage('general', 'held while the bridge stops')
      await waitFor(() => queued, 4000, 'message queued on main')
      queued = false
      const control = await hh.app.sendSessionControl('general', { action: 'compact' })
      await waitFor(() => queued, 4000, 'control queued on main')
      const stopping = hh.bridge.stop()
      held.resolve()
      await settled(hh)
      expectUntouched(hh, sent)
      expect(acksFor(hh, control.id as string, 'consumed')).toHaveLength(0)
      stop.resolve()
      await stopping
      const { b, notes } = await restart(hh, main)
      await expectDeliveredOnce(hh, b, notes, sent)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a hand-over still unresolved when stop gives up waiting: its books are skipped cleanly, nothing is acked, and the restart gets it again (a duplicate, not a loss)',
    async () => {
      // The cap on stop's wait for hand-overs under way (1 s) can run out on a channel that answers slowly. The store is closed
      // then, and the write that returns afterwards must not throw (no error line, nothing half marked) or ack: the relay replays.
      const { hh, main } = await setup()
      let finishWrite = () => {}
      const written = new Promise<void>((r) => {
        finishWrite = r
      })
      open.push(finishWrite)
      const started: string[] = []
      hh.bridge.setEmit(async (x) => {
        started.push(x.meta.message_id as string)
        await written
        hh.notes.push(x)
      })
      const sent = await hh.app.sendMessage('general', 'the channel answers after stop gave up')
      await waitFor(() => started.includes(sent.client_msg_id as string), 4000, 'the write to the agent to start')
      await hh.bridge.stop() // waits the cap, then closes the store with the write still open
      finishWrite()
      await hh.bridge.inbound?.idle()
      expect(hh.notes).toHaveLength(1) // the old agent has it
      expect(acksFor(hh, sent.id, 'consumed')).toHaveLength(0)
      const next = await restart(hh, main)
      await waitFor(() => next.notes.some((x) => x.meta.message_id === sent.client_msg_id), 8000, 'the replay')
      expect(next.notes.filter((x) => x.meta.message_id === sent.client_msg_id)).toHaveLength(1)
    },
    HARNESS_START_MS + t(40_000), // its waits add up to 36 s (each at its x3), plus the harness start
  )

  test(
    'handed to the agent but not finished when stop begins: it finishes its books first, so nobody gets it twice',
    async () => {
      // The agent's channel took the message (the write is slow to return) and stop began: marking it seen and acking it consumed
      // must happen before the store closes, or the relay replays a message the agent already has.
      const { hh, main } = await setup()
      const started: string[] = []
      let finishWrite = () => {}
      const written = new Promise<void>((r) => {
        finishWrite = r
      })
      open.push(finishWrite)
      hh.bridge.setEmit(async (x) => {
        started.push(x.meta.message_id as string)
        await written
        hh.notes.push(x)
      })
      const sent = await hh.app.sendMessage('general', 'being written when the bridge stops')
      await waitFor(() => started.includes(sent.client_msg_id as string), 4000, 'the write to the agent to start')
      let waitingForBooks: () => void = () => {}
      const asked = new Promise<void>((r) => {
        waitingForBooks = r
      })
      const ib = hh.bridge.inbound as { idle(): Promise<void> }
      const realIdle = ib.idle.bind(ib)
      ib.idle = () => {
        waitingForBooks()
        return realIdle()
      }
      const stopped = hh.bridge.stop()
      await Promise.race([asked, stopped]) // a stop that does not wait for the books ends here, with the write still open
      finishWrite()
      await stopped
      expect(hh.notes).toHaveLength(1)
      const before = hh.relay.rec.frames.length
      const { b, notes } = await restart(hh, main)
      expect(b.ctx.store.hasSeen(sent.client_msg_id as string)).toBe(true) // it was marked before the store closed
      await hh.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge' })
      await waitFor(() => b.client?.connected === true, 10_000, 'the new bridge to be connected')
      await b.inbound?.idle()
      // not given again. The agent never answered it, so the restart tells it so, once, in a system note (D39, posted after ready
      // without being awaited): wait for that note, then it is the only one
      await waitFor(() => notes.length > 0, 4000, 'the D39 note')
      expect(notes).toHaveLength(1)
      expect(notes[0]?.meta.kind).toBe('system')
      expect(
        hh.relay.rec.frames.slice(before).filter((r) => r.direction === 'to_bridge' && r.raw.id === sent.id),
      ).toHaveLength(0)
    },
    HARNESS_START_MS + t(55_000), // its waits add up to 54 s (12 + 30 + 12, each at its x3), plus the harness start
  )

  test(
    'stop waits for a read_inbound result that is still on its way to the agent, so the claim is not stranded by a park',
    async () => {
      // server.ts tells the bridge when a read_inbound response is handed to the transport (resultPending / resultWritten). A
      // stop that began in between waits for that write, within a cap, before the session's process goes.
      const { hh } = await setup()
      const sent = await hh.app.sendMessage('trip', 'read, but the answer is still being written')
      await waitFor(() => (hh.bridge.router?.store.unclaimed('trip').length ?? 0) === 1, 4000, 'the route')
      const worker = await startWorkerBridge(hh)
      worker.resultPending('req-1')
      const r = JSON.parse((await worker.callTool('read_inbound', {})).content[0]?.text ?? '{}')
      expect(r.messages).toHaveLength(1) // claimed
      expect(hh.bridge.router?.store.claimedBy(sent.client_msg_id as string)).toBe('worker:trip')
      const stopping = worker.stop().then(() => 'stopped')
      // timing-ok: negative window, from stop() starting: shorter than the code's own 1 s cap on the write, so stop is still waiting
      expect(await Promise.race([stopping, sleep(300).then(() => 'waiting')])).toBe('waiting')
      worker.resultWritten('req-1')
      expect(await stopping).toBe('stopped')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a Run tap refused because the bridge is stopping is not spent: it is unmarked, and the restart runs it once',
    async () => {
      // A Run is marked seen BEFORE the agent is told (so a replay never runs a script twice). A refused hand-over told nobody
      // and ran nothing, so the mark must go back, or the relay's replay would be consumed as "already handled".
      const { hh, main } = await setup()
      let refused = 0
      hh.bridge.setEmit(async () => {
        refused++
        throw new BridgeStopping()
      })
      const tap = await hh.app.buildMessage('general', runText('echo hello\n', 'sh') as string, {
        intent: 'run',
        run_block: { message_id: newId('m'), index: 0 },
      })
      hh.app.send(tap)
      await waitFor(() => refused === 1, 4000, 'the refused hand-over')
      await settled(hh)
      expectUntouched(hh, tap)
      expect(hh.bridge.ctx.store.hasSeen(tap.id as string)).toBe(false)
      await hh.bridge.stop()
      const next = await restart(hh, main)
      await expectDeliveredOnce(hh, next.b, next.notes, tap)
      expect(next.notes.find((x) => x.meta.message_id === tap.client_msg_id)?.meta).toMatchObject({ run: 'tap' })
    },
    HARNESS_START_MS + t(30_000),
  )
})
