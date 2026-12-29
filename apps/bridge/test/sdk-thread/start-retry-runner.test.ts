// A thread that failed to start tries again by itself (runner.ts, start-retry.ts), on the fake query and the fake clock.
import { afterEach, expect, it } from 'bun:test'
import { FAKE_THREAD } from '@talos-app/testkit'
import type { StoredSdk } from '../../src/sdk-thread/port.ts'
import { freshEntry } from '../../src/sdk-thread/rec.ts'

import { flush, MemStore, rig as session } from './rig.ts'

type Refusal = 'kit' | 'tamper' | 'folder' | null
function rig(o: { store?: MemStore; refusal?: Refusal } = {}) {
  const state = { refusal: o.refusal === undefined ? 'kit' : o.refusal, plans: 0 }
  const r = session(
    {},
    () => FAKE_THREAD,
    {},
    {
      store: o.store ?? new MemStore(),
      plan: (r) => {
        state.plans++
        if (state.refusal === 'kit')
          return {
            refused: { code: 'start_failed', detail: 'no sealed kit', hookMissing: 'no sealed kit', hookAbsent: true },
          }
        // a kit that is there but not sealed: the hook reports a problem, never "absent"
        if (state.refusal === 'tamper')
          return {
            refused: {
              code: 'start_failed',
              detail: 'the kit release can be written, so the release is not sealed',
              hookMissing: 'the kit release can be written, so the release is not sealed',
            },
          }
        if (state.refusal === 'folder')
          return {
            refused: {
              code: 'start_failed',
              detail: `the folder ${r.thread.cwd} cannot be resolved, so no session starts`,
            },
          }
        return {
          launch: {
            session: `t-${r.thread.id}`,
            argv: [
              '/usr/bin/claude',
              '--settings',
              `/h/workers/${r.thread.id}/settings.json`,
              '--session-id',
              r.sessionId,
            ],
            cwd: r.thread.cwd,
            env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
          },
          settingsJSON: '{}',
          cwd: r.thread.cwd,
        }
      },
    },
  )
  return { ...r, state }
}
const rigs: Array<ReturnType<typeof rig>> = []
const mk = (o?: Parameters<typeof rig>[0]) => {
  const r = rig(o)
  rigs.push(r)
  return r
}
const ID = FAKE_THREAD.id
const tick = async (r: ReturnType<typeof rig>, ms: number) => {
  r.clock.advance(ms)
  await flush()
}
afterEach(() => {
  for (const r of rigs.splice(0)) {
    r.runner.detach()
  }
})

it('starts the thread on a retry once the kit has appeared', async () => {
  const r = mk()
  expect(await r.runner.notify(ID)).toBe('failed')
  expect(r.sdk.children.length).toBe(0)
  await tick(r, 29_999)
  expect(r.runner.stateOf(ID)).toBe('failed')
  r.state.refusal = null // the kit appears
  await tick(r, 1)
  expect(r.runner.stateOf(ID)).toBe('idle')
  expect(r.sdk.children.length).toBe(1)
})

it('cancels the wait on the owner’s stop', async () => {
  const r = mk()
  await r.runner.notify(ID)
  await r.runner.stop(ID)
  expect(r.clock.pending).toBe(0)
  r.state.refusal = null
  await tick(r, 24 * 3600_000)
  expect(r.runner.stateOf(ID)).toBe('off')
  expect(r.sdk.children.length).toBe(0)
})

it('does not retry a kit that is there but not sealed, linked, writable or changed, but once after an update of Talos', async () => {
  const store = new MemStore()
  const r = mk({ store, refusal: 'tamper' })
  expect(await r.runner.notify(ID)).toBe('failed')
  await tick(r, 24 * 3600_000)
  expect(r.state.plans).toBe(1)
  store.map.set(ID, { ...(store.map.get(ID) as StoredSdk), failedIn: 'before the update' })
  const next = mk({ store, refusal: 'tamper' })
  await next.runner.restore()
  for (const _ of [1, 2]) await tick(next, 24 * 3600_000)
  expect(next.state.plans).toBe(1)
})

// #2422: the thread's folder was not there
const SAVED = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
/** A bridge whose thread had a conversation, and whose next message met a missing folder. */
async function folderGone() {
  const store = new MemStore()
  const entry = { ...freshEntry(FAKE_THREAD), state: 'parked' as const, session_id: SAVED }
  store.save(ID, { entry, owed: false, start: null, switchingUntil: null, turn: null })
  const r = mk({ store, refusal: 'folder' })
  await r.runner.restore()
  expect(await r.runner.notify(ID)).toBe('failed')
  return { store, r }
}

it('tries a start whose folder was missing once when Talos opens again, and delivers the message when the folder is back', async () => {
  const { store, r } = await folderGone()
  r.runner.detach()
  const still = mk({ store, refusal: 'folder' })
  await still.runner.restore()
  await tick(still, 24 * 3600_000)
  expect(still.state.plans).toBe(1)
  expect(still.runner.stateOf(ID)).toBe('failed')
  still.runner.detach()
  const back = mk({ store, refusal: null })
  await back.runner.restore()
  expect(back.runner.stateOf(ID)).toBe('running')
  expect(back.runner.entryOf(ID)?.session_id).toBe(SAVED)
  expect(back.sdk.children.length).toBe(1)
})
