// After a (re)connect the relay holds no picture of what each session waits on until `workers.status` comes, and every held
// frame may send a push whose icon number needs that picture. So the status goes before anything held.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type MessageT, newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { replyFrame } from '../src/frames-out.ts'
import { HARNESS_START_MS, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(HARNESS_START_MS + t(60_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** A bridge with the dedicated thread "trip", its supervisor's file saying that session waits at a sign-in. */
async function waiting(relayFeatures?: string[]): Promise<Harness> {
  h = await startHarness({
    ...(relayFeatures ? { relay: { relayFeatures } } : {}),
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
  writeWorkers(h.home)
  return h
}

function writeWorkers(home: string) {
  const now = Date.now()
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(now).toISOString(),
        workers_supported: true,
        reads_control: true,
      },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: process.pid,
          cwd: home,
          error: null,
          needs_you: { kind: 'sign in', since: new Date(now - 12 * 60_000).toISOString() },
        },
      },
    }),
  )
}

/** A reply the relay never acked, as one written while the link was down leaves it. */
function holdReply(x: Harness): string {
  const m = {
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'Done.',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  } as MessageT
  const frame = replyFrame(Date.now(), m)
  x.bridge.ctx.store.addMessage(m)
  x.bridge.ctx.store.outboxAdd(frame.id, 'reply', JSON.stringify(frame), Date.now())
  return frame.id
}

/** Drops the link with a reply held, waits for that reply to land on the next one, and gives what the bridge sent there. */
async function reconnect(x: Harness) {
  const id = holdReply(x)
  const before = x.relay.frames.length
  x.relay.dropBridge()
  await waitFor(() => x.bridge.ctx.store.outboxGet(id) === undefined, 15_000, 'the held reply acked')
  const sent = x.relay.frames
    .slice(before)
    .filter((f) => f.direction === 'from_bridge')
    .map((f) => f.frame)
  return { sent, reply: sent.findIndex((f) => f.id === id) }
}

describe('what each session waits on goes before the held frames', () => {
  test('on every reconnect, with no poll in between and nothing changed since the last status', async () => {
    const x = await waiting()
    x.bridge.optionCTick() // the relay had this very picture before the drop
    for (const round of [1, 2]) {
      const { sent, reply } = await reconnect(x)
      const status = sent.findIndex((f) => f.type === 'workers.status')
      expect(status, `round ${round}: a status was sent`).toBeGreaterThanOrEqual(0)
      expect(status, `round ${round}: before the reply`).toBeLessThan(reply)
      const f = sent[status] as unknown as { status: { threads: Array<{ thread_id: string; needs_you?: object }> } }
      expect(f.status.threads.find((w) => w.thread_id === 'trip')?.needs_you).toMatchObject({ kind: 'sign in' })
    }
  })

  test('a status that cannot be worked out does not hold the reply back', async () => {
    const x = await waiting()
    const router = x.bridge.router as unknown as { status: () => never }
    router.status = () => {
      throw new Error('disk busy')
    }
    const { reply } = await reconnect(x)
    expect(reply).toBeGreaterThanOrEqual(0)
  })
})
