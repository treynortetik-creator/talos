// The bell counts Main's own wait once, even when its thread is marked as waiting too.
import {
  type CardT,
  composeSignInCard,
  type StatusNeedsYouT,
  WORKER_NEEDS_YOU_KINDS,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { mainWaitThread } from '../../src/features/thread-sessions/mainWait.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => localStorage.clear())

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const SIGN_IN: StatusNeedsYouT = { kind: 'sign in', since: ago(5) }
const status = (main_needs_you: StatusNeedsYouT): WorkersStatusT => ({
  supported: true,
  supervisor_online: true,
  threads: [],
  governor: { state: 'ok' },
  at: new Date().toISOString(),
  main_needs_you,
})

function open() {
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    unread: {},
    statuses: {},
    presence: { ...s.presence, bridge_online: true, features: ['host/mac'] },
  }))
  renderWith(<BellList />, client)
  return client
}
const send = (client: FakeClient, s: WorkersStatusT) => act(async () => client.emit('workers.status', { status: s }))
const rows = () => document.querySelectorAll('[data-bell-line="main"]')
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))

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
    expect(document.querySelectorAll('[data-bell-line]')).toHaveLength(1)
    click(/^More actions for /)
    click('Snooze')
    click(/^In an hour/)
    expect(rows()).toHaveLength(0)
    click('Snoozed (1)')
    expect(screen.getByText(/^Back (today|tomorrow) /)).toBeTruthy()
    click(/^Bring back now/)
    expect(screen.queryByText('Snoozed (1)')).toBeNull()
    expect(rows()).toHaveLength(1)
    click(/^More actions for /)
    click('Snooze')
    click(/^Monday|^Next Monday/)
    expect(rows()).toHaveLength(0)
    await send(client, status({ ...SIGN_IN, since: ago(1) }))
    expect(rows()).toHaveLength(1)
  })
})
