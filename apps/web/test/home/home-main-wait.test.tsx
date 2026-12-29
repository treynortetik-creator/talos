// #2165: Main's own wait (`workers.status` main_needs_you) is one row under Needs you, counted once in Home's tab and the nav
// badge, and never shown while the app or the Mac is offline.
import {
  type CardT,
  composeSignInCard,
  type StatusNeedsYouT,
  WORKER_NEEDS_YOU_KINDS,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { useNeedsYouCount } from '../../src/features/home/useHomeModel.ts'
import { mainWaitThread } from '../../src/features/thread-sessions/mainWait.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

/** The number the tab title and the app's icon are made from, drawn so a test can read it. */
function Badge() {
  const n = useNeedsYouCount()
  return n > 0 ? (
    <span role="img" aria-label={`${n} need you`}>
      {n}
    </span>
  ) : null
}

beforeEach(() => localStorage.clear())

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const SIGN_IN: StatusNeedsYouT = { kind: 'sign in', since: ago(5) }
const status = (needs?: StatusNeedsYouT, over: Partial<WorkersStatusT> = {}): WorkersStatusT => ({
  supported: true,
  supervisor_online: true,
  threads: [],
  governor: { state: 'ok' },
  at: new Date().toISOString(),
  ...(needs ? { main_needs_you: needs } : {}),
  ...over,
})

function open(opts: Parameters<typeof setup>[0] = {}) {
  const client = setup(opts)
  client.store.setState((s) => ({
    ...s,
    unread: {},
    statuses: {},
    presence: { ...s.presence, bridge_online: true, features: ['host/mac'] },
  }))
  renderWith(
    <>
      <HomeScreen />
      <Badge />
    </>,
    client,
  )
  return client
}
const send = (client: FakeClient, s: WorkersStatusT) => act(async () => client.emit('workers.status', { status: s }))
const group = () => document.querySelector('[data-group="needs_you"]') as HTMLElement | null
const rows = () => [...(group()?.querySelectorAll('[data-row-id]') ?? [])] as HTMLElement[]

describe('Main waiting for the owner', () => {
  it('the card with Claude’s sign-in link counts for Main’s sign-in in whichever thread it is, and for no other wait', () => {
    const { threads } = setup().store.getState()
    for (const thread_id of ['general', 'other']) {
      const card = composeSignInCard({
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4AA',
        prompt: {
          id: 'Dv5Qm8ZtRx3Cw9PkNa2HdB',
          url: 'https://claude.ai/oauth/authorize?code=true',
          thread: null,
          retry: false,
          expires_at: ago(-15),
        },
        thread_id,
        thread_name: 'A thread',
        now: Date.now(),
      }) as CardT
      expect(card).toBeTruthy()
      const shown = (kind: string, c: CardT = card) =>
        mainWaitThread({ thread_id: 'general', since: ago(5), kind, label: kind }, threads, [c], Date.now()) !==
        undefined
      expect(shown('sign in'), thread_id).toBe(false)
      expect(shown('sign in', { ...card, expires_at: ago(1) }), `${thread_id}, run out`).toBe(true)
      for (const kind of WORKER_NEEDS_YOU_KINDS) if (kind !== 'sign in') expect(shown(kind), kind).toBe(true)
    }
  })

  it('a snooze hides this wait only: the next one shows', async () => {
    const client = open()
    const marked = { general: { thread_id: 'general', state: 'needs_you' as const, since: ago(5) } }
    await act(async () => client.store.setState((s) => ({ ...s, statuses: marked })))
    await send(client, status(SIGN_IN))
    fireEvent.contextMenu(rows()[0] as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    fireEvent.click(screen.getByRole('button', { name: /^In an hour/ }))
    expect(rows()).toHaveLength(0)
    // it waits in Up next, says when it comes back, and can come back early
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Up next (1)' }), { button: 0, ctrlKey: false })
    const waiting = document.querySelector<HTMLElement>('[data-row-id^="main:"]')
    expect(waiting?.textContent).toMatch(/Back (today|tomorrow) /)
    fireEvent.contextMenu(waiting?.querySelector('button') ?? (waiting as HTMLElement))
    fireEvent.click(screen.getByRole('button', { name: 'Bring back now' }))
    expect(screen.getByRole('tab', { name: 'Up next (0)' })).toBeTruthy()
    fireEvent.mouseDown(screen.getByRole('tab', { name: /^Needs you/ }), { button: 0, ctrlKey: false })
    expect(rows()).toHaveLength(1)
    fireEvent.contextMenu(rows()[0] as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    fireEvent.click(screen.getByRole('button', { name: /^Monday|^Next Monday/ }))
    expect(rows()).toHaveLength(0)
    await send(client, status({ ...SIGN_IN, since: ago(1) }))
    expect(rows()).toHaveLength(1)
  })
})
