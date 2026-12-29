import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type MessageT, QUIET_LINES_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import * as Q from '../src/router/quiet-words.ts'
import { eventually, type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const MIN = 60_000
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function start(relayFeatures: string[] = []) {
  h = await startHarness({
    relay: { relayFeatures },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  return h
}

type Over = Record<string, unknown>
/** workers.json: Trip's session is live, and was last active `idleMin` minutes ago (nothing: no last_active_at). */
let writes = 0
function writeWorkers(x: Harness, over: Over = {}, idleMin: number | null = 6, heartbeat = new Date().toISOString()) {
  const path = join(x.home, 'workers.json')
  writeFileSync(
    path,
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: heartbeat, workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: SESSION,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/project',
          restarts: [],
          error: null,
          ...(idleMin === null ? {} : { last_active_at: new Date(Date.now() - idleMin * MIN).toISOString() }),
          ...over,
        },
      },
    }),
  )
  // every write must look new to the reader (it keeps what it read while the file's time and size are unchanged): a distinct time each
  writes++
  const t = new Date(Date.now() + writes * 2_000)
  utimesSync(path, t, t)
}

/** An owner message the session read `readMin` minutes ago (routed, then claimed by the session). */
function claimed(
  x: Harness,
  id: string,
  readMin: number,
  over: { kind?: string; thread?: string; trust?: string } = {},
) {
  const store = x.bridge.router?.store
  const at = Date.now() - readMin * MIN
  store?.addRoute({
    message_id: id,
    thread_id: 'trip',
    notification: {
      content: 'a question',
      meta: {
        message_id: id,
        thread_id: over.thread ?? 'trip',
        trust: over.trust ?? 'owner',
        kind: over.kind ?? 'text',
      },
    },
    woke_at: at - 1_000,
    deadline_at: at + MIN,
    cold: false,
  })
  store?.claim(id, 'worker:trip', at)
}

const noticesIn = (x: Harness, thread = 'trip'): MessageT[] =>
  x.bridge.ctx.store
    .page({ thread_id: thread, limit: 50 })
    .messages.filter((m) => m.author === 'system' && m.text === Q.QUIET.text('Trip'))
const tick = (x: Harness) => x.bridge.optionCTick() // timing-ok: negative window: nothing is posted

test('a message to a sub-thread the session serves: the notice is where the owner asked, the action opens the SESSION’s terminal', async () => {
  const x = await start()
  writeWorkers(x)
  claimed(x, 'm1', 6, { thread: 'general' })
  tick(x)
  await eventually(() => expect(noticesIn(x, 'general')).toHaveLength(1))
  expect((noticesIn(x, 'general')[0] as MessageT).actions).toEqual([{ kind: 'open_terminal', thread: 'trip' }])
})

describe('the last pane lines, in the app only', () => {
  const GH = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`
  const sentLines = (x: Harness) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'quiet.lines')
      .map((f) => f.raw as { message_id: string; thread_id: string; lines: string[] })

  test('the notice is the fixed words only; the lines go in a separate ephemeral frame for that message, redacted and capped AGAIN by the bridge', async () => {
    const x = await start([QUIET_LINES_FEATURE])
    claimed(x, 'm_01HZ00000000000000000PL1', 6)
    writeWorkers(x, {
      quiet_lines: [
        'one',
        `export TOKEN=${GH}`,
        `mail jane@example.com ${'z'.repeat(150)}`,
        'zq-marker-four',
        'zq-marker-five',
      ],
    })
    tick(x)
    await eventually(() => expect(noticesIn(x)).toHaveLength(1))
    await eventually(() => expect(sentLines(x)).toHaveLength(1))
    const [frame] = sentLines(x)
    const notice = noticesIn(x)[0] as MessageT
    expect(frame?.message_id).toBe(notice.id)
    expect(frame?.thread_id).toBe('trip')
    expect(frame?.lines).toHaveLength(3)
    for (const l of frame?.lines ?? []) expect([...l].length).toBeLessThanOrEqual(100)
    const all = JSON.stringify(frame?.lines)
    expect(all).not.toContain(GH)
    expect(all).not.toContain('jane@example.com')
    // the notice carries none of it: not in its text, not in the stored copy, not in any durable frame the bridge sent
    expect(notice.text).toBe(Q.QUIET.text('Trip'))
    expect(JSON.stringify(notice)).not.toContain('zq-marker-four')
    const durable = x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.raw.type !== 'quiet.lines')
      .map((f) => JSON.stringify(f.raw))
      .join(' ')
    expect(durable).not.toContain('zq-marker-five')
    expect(JSON.stringify(x.bridge.ctx.store.page({ thread_id: 'trip', limit: 50 }))).not.toContain('zq-marker-five')
  })
})
