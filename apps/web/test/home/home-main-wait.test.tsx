// #2165: Main's own wait (`workers.status` main_needs_you) is one row under Needs you, counted once in Home's tab and the nav
// badge, and never shown while the app or the Mac is offline.
import {
  ACCOUNT_SWITCH_CHOICE_PREFIX,
  type CardT,
  composeDialogCard,
  composeSignInCard,
  type DialogKindT,
  type StatusNeedsYouT,
  USAGE_LIMIT_OPTIONS,
  WORKER_NEEDS_YOU_KINDS,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { useNeedsYouCount } from '../../src/features/home/useHomeModel.ts'
import { mainWaitThread } from '../../src/features/thread-sessions/mainWait.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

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
const USAGE: StatusNeedsYouT = { kind: 'usage limit', since: ago(5), resets_at: ago(-60) }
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
const expectCount = (n: number) => {
  expect(rows()).toHaveLength(n)
  expect(screen.getByRole('tab', { name: `Needs you (${n})` })).toBeTruthy()
  if (n > 0) expect(screen.getByRole('img', { name: `${n} need you` })).toBeTruthy()
  else expect(screen.queryByRole('img', { name: /need you$/ })).toBeNull()
}
const presence = (client: FakeClient, bridge_online: boolean) =>
  act(async () => client.store.setState((s) => ({ ...s, presence: { ...s.presence, bridge_online } })))

const OPTIONS: Partial<Record<DialogKindT, string[]>> = {
  login: [],
  usage_limit: [USAGE_LIMIT_OPTIONS[0]],
  account_switch: [`${ACCOUNT_SWITCH_CHOICE_PREFIX}these accounts`],
}
const dialogCard = (kind: DialogKindT = 'dev_channels', dialogId = 'Dv5Qm8ZtRx3Cw9PkNa2HdB', thread_id = 'general') =>
  composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4AA',
    dialog: {
      id: dialogId,
      kind,
      subject: kind === 'login' ? null : 'server:talos-app',
      options: OPTIONS[kind] ?? ['Yes', 'No'],
      cursor: null,
      seen_at: new Date().toISOString(),
      expires_at: ago(-15),
    },
    thread_id,
    thread_name: 'General',
    now: Date.now(),
  }) as CardT

describe('Main waiting for the owner', () => {
  it.each([
    ['a sign-in', SIGN_IN, 'Needs you at the Mac · to sign in'],
    ['its usage limit', USAGE, 'Usage limit · resets '],
  ])('%s: one row with the reason, counted once in the tab and the badge', async (_n, needs, words) => {
    const client = open()
    expectCount(0)
    await send(client, status(needs))
    expectCount(1)
    expect(rows()[0]?.textContent).toContain(words)
    expect(within(rows()[0] as HTMLElement).getByText('Needs you')).toBeTruthy()
    expect(screen.queryByText('Nothing needs you right now.')).toBeNull()
    await send(client, status()) // the wait is over
    expectCount(0)
  })

  it.each([
    ['a sign-in', SIGN_IN],
    ['its usage limit', USAGE],
  ])('%s: no row while the Mac or the app is offline', async (_n, needs) => {
    const client = open()
    await send(client, status(needs))
    expectCount(1)
    await presence(client, false)
    expectCount(0)
    await presence(client, true)
    expectCount(1)
    await send(client, status(needs, { supervisor_online: false }))
    expectCount(0)
    await send(client, status(needs))
    await act(async () => client.store.setState((s) => ({ ...s, connection: 'offline' })))
    expectCount(0)
  })

  it('is not counted again when Main’s dialog is already a card, but an unrelated card does not hide it', async () => {
    const client = open({ cards: [dialogCard()] })
    await send(client, status({ kind: 'development channels', since: ago(5) }))
    expectCount(1)
    await act(async () => client.store.setState((s) => ({ ...s, cards: [makeCard()] })))
    expectCount(2)
  })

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
