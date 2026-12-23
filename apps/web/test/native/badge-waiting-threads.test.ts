// The icon of the open app (iPhone and installed web app) counts a thread that waits on the owner with no card, by the rule
// Home's "Needs you" uses. The real badge starters on the fake client, whose `workers.status` frames are the protocol's.
import { WorkersStatus, type WorkersStatusT } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { buildHome } from '../../src/features/home/groups.ts'
import { startNativeBadge } from '../../src/features/native/badge.ts'
import { startReadSync } from '../../src/features/pwa/readSync.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const SINCE = '2026-10-28T15:30:00.000Z'
const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const workers = (ids: string[], supervisor_online = true): WorkersStatusT =>
  WorkersStatus.parse({
    supported: true,
    supervisor_online,
    threads: ids.map((thread_id) => ({ thread_id, state: 'live', needs_you: { kind: 'sign in', since: SINCE } })),
    governor: { state: 'ok' },
    at: SINCE,
  })

let stops: Array<() => void> = []
beforeEach(() => {
  resetLinkShownForTests()
  useSession.setState({ status: 'authed' })
})
afterEach(() => {
  for (const s of stops.splice(0)) s()
  stops = []
  setLinkGraceForTests(0)
  vi.useRealTimers()
  useSession.setState({ status: 'loading' })
})

function world(over: Record<string, unknown> = {}) {
  const client = setup({ cards: [] })
  client.store.setState((s) => ({ ...s, cards: [], unread: {}, statuses: {}, readySeq: 1, ...over }))
  const native: number[] = []
  const web: number[] = []
  stops.push(
    startNativeBadge(
      client,
      {
        Capacitor: {
          isNativePlatform: () => true,
          getPlatform: () => 'ios',
          Plugins: { TalosPush: { setBadge: async (a: { count: number }) => void native.push(a.count) } },
        },
      },
      () => NOW,
    ),
    startReadSync(
      client,
      {
        navigator: {
          setAppBadge: async (n: number) => void web.push(n),
          clearAppBadge: async () => void web.push(0),
        },
      },
      () => NOW,
      async () => null,
      () => {},
    ),
  )
  const icons = () => [native.at(-1), web.at(-1)]
  const home = (w?: WorkersStatusT) =>
    buildHome({ ...client.store.getState(), workers: w }, { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
      .needsYouCount
  return { client, native, web, icons, home }
}

describe('the open app’s icon', () => {
  it('a sign-in wait with no card and no unread is 1 on Home and on both icons, and 0 when it ends', () => {
    const w = world()
    expect(w.icons()).toEqual([0, 0])
    w.client.emit('workers.status', { status: workers(['general']) })
    expect(w.home(workers(['general']))).toBe(1)
    expect(w.icons()).toEqual([1, 1])
    w.client.emit('workers.status', { status: workers([]) })
    expect(w.icons()).toEqual([0, 0])
  })

  it('a card in the thread already stands for it', () => {
    const w = world({ cards: [makeCard({ thread_id: 'general' })] })
    w.client.emit('workers.status', { status: workers(['general']) })
    expect(w.home(workers(['general']))).toBe(1)
    expect(w.icons()).toEqual([1, 1])
  })

  it('opening the app never clears a right number before the waits of the new snapshot are read', async () => {
    const w = world({ readySeq: undefined })
    await new Promise((r) => setTimeout(r, 0)) // the fake hands a new `ready` listener an empty one first
    expect(w.icons()).toEqual([undefined, undefined])
    // the real client's order: the snapshot reaches the store, then the frame its listeners
    w.client.store.setState((s) => ({ ...s, readySeq: 1 }))
    w.client.emit('ready', { workers_status: workers(['general']) } as never)
    await Promise.resolve()
    expect(w.native).toEqual([1])
    expect(w.web).toEqual([1])
  })
})
