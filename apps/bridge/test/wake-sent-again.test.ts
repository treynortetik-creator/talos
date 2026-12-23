// A message sent again (Ask again, Send again, Retry) is queued under `<id>~again` or `<id>~retry~<record>`. The wake file takes plain ids only,
// so naming the copy's own id made the whole write fail: the parked session was never started for it, nor for any later message while it waited.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { readWake, workerDir } from '../src/worker/files.ts'
import { configCards, eventually, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))
const A1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4A1'
const B1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4B1'
const RECORD = '3f2a9c1e-7b5d-4e8f-a1c2-9d0e4b6f8a13'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

function session(x: Harness, state: string) {
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: {
          state,
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/trip',
          restarts: [],
          error: null,
        },
      },
    }),
  )
}

async function hub() {
  const x = await startHarness({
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
          session_opts: { cwd: '/home/alex/trip' },
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  h = x
  await waitFor(() => existsSync(join(x.home, 'run', 'hub.sock')))
  session(x, 'live')
  return { x, router: x.bridge.router as ThreadRouter }
}

const owner = (id: string, text = 'Book it'): Notification => ({
  content: text,
  meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' } as never,
})
/** The supervisor takes a wake by moving it away. */
const taken = (x: Harness) => rmSync(join(workerDir(x.home, 'trip'), 'wake'), { force: true })

for (const why of ['unanswered', undefined] as const)
  test(`${why ? 'Ask again' : 'Send again'} on a parked thread wakes its session`, async () => {
    const { x, router } = await hub()
    await router.route(owner(A1))
    expect(readWake(x.home, 'trip')?.message_ids).toEqual([A1])
    taken(x)
    expect(readInbound({ ...x.bridge.ctx, config: x.bridge.ctx.config } as never, 'trip').messages).toHaveLength(1)
    session(x, 'parked') // it read the message, said nothing, and its session ended
    await x.bridge.ctx.updateResend?.offer({ thread: 'trip', name: 'Trip', ids: [A1], ...(why ? { why } : {}) })
    await eventually(() => expect(configCards<CardT>(x)).toHaveLength(1))
    const card = configCards<CardT>(x)[0] as CardT
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await eventually(() => expect(router.store.unclaimed('trip').map((r) => r.message_id)).toEqual([`${A1}~again`]))
    await eventually(() => expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('done')) // the card says "Sent it again."
    expect(readWake(x.home, 'trip')?.message_ids).toEqual([A1]) // the pointer that starts the session
  })

test('a Retry copy wakes the session, and a later message is not held up by it', async () => {
  const { x, router } = await hub()
  session(x, 'parked')
  await router.route(owner(`${A1}~retry~${RECORD}`))
  expect(readWake(x.home, 'trip')?.message_ids).toEqual([A1])
  taken(x)
  await router.route(owner(B1, 'Second'))
  expect(readWake(x.home, 'trip')?.message_ids).toEqual([A1, B1])
})
