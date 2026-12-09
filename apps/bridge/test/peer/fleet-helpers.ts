// Shared by the fleet tests: one machine of the fleet (an install, its fleet lead thread and the thread sessions asked for), the links
// between machines, and what the tests read back. See fleet.test.ts.
import { expect } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, t } from '@talos-app/testkit'
import { Bridge } from '../../src/bridge.ts'
import { loadEnv } from '../../src/config.ts'
import { pgidOf } from '../../src/hub/server.ts'
import { nullLogger } from '../../src/log.ts'
import { notePeerChanges } from '../../src/peer/changes.ts'
import type { PaneIO } from '../../src/session/typed-command.ts'
import { HARNESS_START_MS } from '../helpers.ts'
import { type Install, install, link, text } from './helpers.ts'

export const NONCE = 'test-nonce-0123456789abcdef'
export const open: Array<{ stop(): Promise<void> }> = []
/** Stops every machine and thread session a test started (each fleet test file calls it from its own afterEach). */
export async function closeAll() {
  for (const x of open.splice(0).reverse()) await x.stop()
}

export const thread = (id: string, name: string, opts?: Record<string, unknown>) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  mirror: true,
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
  ...(opts ? { session_opts: opts } : {}),
})

/** A config with the fleet lead `trip` (the owner marked it) and an ordinary thread session `garden`. */
export const fleetConfig = (c: Record<string, unknown> & { threads: unknown[] }) =>
  ({
    ...c,
    threads: [...c.threads, thread('trip', 'Trip', { fleet_lead: true }), thread('garden', 'Garden')],
    dedicated: { enabled: true },
  }) as never

export function writeWorkers(home: string, state: string) {
  const entry = {
    session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
    tmux: 't-x',
    pane_pid: ['parked', 'off', 'failed'].includes(state) ? 0 : (pgidOf(process.pid) as number),
    cwd: home,
    restarts: [],
    error: null,
    state,
  }
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: { trip: entry, garden: entry },
    }),
  )
}

/** The supervisor's file the install reads Main's mode from (peer/fleet-mode.ts): Main started in `mode`. */
export function writeMainMode(home: string, mode: string) {
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({ agent_dir: join(home, 'agent'), args: ['--permission-mode', mode] }),
  )
}

export function modePane(mode: string): PaneIO {
  const footer: Record<string, string> = {
    default: '⏸ manual mode on',
    acceptEdits: '⏵⏵ accept edits on',
    plan: '⏸ plan mode on',
    bypassPermissions: '⏵⏵ bypass permissions on',
    auto: '⏵⏵ auto mode on',
  }
  return {
    livePane: async () => '%0',
    captureEscaped: async () => ['─'.repeat(32), '❯ ', '─'.repeat(32), `  ${footer[mode] ?? ''}`],
    capture: async () => null,
    write: async () => false,
  }
}

/** One machine of the fleet: an install with a fleet lead thread, and the thread sessions it was asked for. */
export async function machine(
  opts: { peerTo?: (url: string) => Install | undefined; sessions?: string[]; state?: string; mode?: string } = {},
): Promise<{ h: Install; sessions: Record<string, Bridge> }> {
  const h = await install({ to: opts.peerTo, config: fleetConfig, bridge: { pollMs: 100 } })
  h.bridge.ctx.panes = modePane(opts.mode ?? 'default')
  open.push(h)
  writeMainMode(h.home, opts.mode ?? 'default')
  writeWorkers(h.home, 'live')
  const sessions: Record<string, Bridge> = {}
  for (const id of opts.sessions ?? []) {
    const w = await connectSession(h, id, opts.mode)
    sessions[id] = w
  }
  if (opts.state && opts.state !== 'live') writeWorkers(h.home, opts.state) // parked only after the sessions said hello
  return { h, sessions }
}

export async function connectSession(h: Install, id: string, mode = 'default') {
  mkdirSync(join(h.home, 'workers', id), { recursive: true })
  writeFileSync(join(h.home, 'workers', id, 'nonce'), NONCE)
  const w = await Bridge.create({
    env: loadEnv({
      TALOS_APP_HOME: h.home,
      TALOS_APP_RELAY_URL: h.relay.httpUrl,
      TALOS_APP_WORKER_THREAD: id,
      TALOS_APP_WORKER_NONCE: NONCE,
    }),
    logger: nullLogger,
  })
  expect(await w.startWorker()).toBe(true)
  w.ctx.panes = modePane(mode)
  open.push(w)
  return w
}

/** Both directions between two machines, each calling the other `name`, the links marked fleet unless told not to. */
export async function fleetLink(
  a: Install,
  b: Install,
  names: { a: string; b: string },
  fleet: { a?: boolean; b?: boolean } = {},
) {
  await link(a, b, { fromCalls: names.b, toCalls: names.a }, { fleet: fleet.a ?? true })
  await link(b, a, { fromCalls: names.a, toCalls: names.b }, { fleet: fleet.b ?? true })
  // Settle link and inbox notices before callers take a baseline for later fleet messages.
  await Promise.all([notePeerChanges(a.bridge.ctx), notePeerChanges(b.bridge.ctx)])
}

export const fsend = (w: Bridge, args: Record<string, unknown>) => w.callTool('fleet_send', args)
export const inbox = async (w: Bridge) =>
  (
    JSON.parse(text((await w.callTool('read_inbound', {})) as never)) as {
      messages: Array<{ content: string; meta: Record<string, string> }>
    }
  ).messages
/** Reads the lead's inbox until something is there (or the time is up). */
export async function arrivals(w: Bridge, ms = t(8000)): Promise<Awaited<ReturnType<typeof inbox>>> {
  const end = Date.now() + ms
  for (;;) {
    const got = await inbox(w)
    if (got.length > 0 || Date.now() > end) return got
    await sleep(t(50)) // timing-ok: polls the lead's inbox until the routed message is there
  }
}
export const jobOf = (r: unknown) => /job (fj_[0-9A-Z]{26})/.exec(text(r as never))?.[1] as string
export const outbox = (h: Install) =>
  h.bridge.ctx.store.db.query('SELECT id, state, job, body FROM peer_outbox ORDER BY created_at').all() as Array<{
    id: string
    state: string
    job: string | null
    body: string
  }>
export const jobs = (h: Install) =>
  h.bridge.ctx.store.db.query('SELECT * FROM fleet_jobs ORDER BY at, job').all() as Array<Record<string, unknown>>
/**
 * The sender's clock is a fake one; a message the worker queued with the real clock is due once the fake clock passes it. The fake
 * clock starts at the real time the install was made, so a fixed step is not enough on a slow machine: the real time may already be
 * more than that past the start. Go to 5 s past whichever is later, the fake time or the real time.
 */
export const tick = (h: Install) => h.clock.advance(Math.max(5_000, Date.now() + 5_000 - h.clock.now()))

export const LONG = HARNESS_START_MS * 2 + t(60_000)
