// P1 "never miss a card or a reply" in the web app (owner calls O2, O19, O21), jsdom against the in-memory fake client.   O2   an expired card says "Ask again"; it sends ONE ordinary message naming the card, no card frame.   O19  an archived thread says so and offers Restore (the ThreadRowMenu patch path); Mac offline disables it.   O21  the phone's icon and the web app's badge are the same number, and both count unread.

import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { useSession } from '../../src/features/auth/session.ts'
import { appBadgeCount, startNativeBadge } from '../../src/features/native/badge.ts'
import { startReadSync } from '../../src/features/pwa/readSync.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { initialClientState, type TalosClient } from '../../src/lib/client.ts'
import type { createFakeClient } from '../../src/lib/fakeClient.ts'
import { LiveCard, makeCard, renderWith, setup } from '../cards/helpers.tsx'

beforeEach(() => useSession.setState({ status: 'authed' }))

const messages = (client: ReturnType<typeof createFakeClient>) => client.sent.filter((f) => f.type === 'message')

describe('O2: Ask again on an expired card', () => {
  it('a permission question that ran out can be asked again: one message, no answer to the old card (#1442)', async () => {
    const ran = makeCard({ kind: 'permission', state: 'expired', reason: 'timeout_ask_again' })
    const gone = makeCard({ kind: 'permission', state: 'expired', reason: 'hook_gone' })
    const plain = makeCard({ kind: 'permission', state: 'expired', reason: 'timeout' }) // a form, a sub-agent, an old bridge
    const client = setup({ cards: [ran, gone, plain] })
    renderWith(<LiveCard id={gone.id} />, client)
    expect(screen.queryByTestId('ask-again')).toBeNull() // that prompt may still be open at the Mac
    cleanup()
    renderWith(<LiveCard id={plain.id} />, client)
    expect(screen.queryByTestId('ask-again')).toBeNull()
    cleanup()
    renderWith(<LiveCard id={ran.id} />, client)
    await userEvent.click(screen.getByTestId('ask-again'))
    await waitFor(() => expect(messages(client)).toHaveLength(1))
    expect(messages(client)[0]?.text).toMatch(/ask me that again.*I have not allowed it yet/)
    expect(client.sent.filter((f) => String(f.type).startsWith('card'))).toEqual([])
  })

  it('a double tap sends once', async () => {
    const card = makeCard({ state: 'expired' })
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    await userEvent.dblClick(screen.getByTestId('ask-again'))
    expect((await screen.findByTestId('ask-again-status')).textContent).toMatch(/new card.*Nothing was approved/)
    expect(messages(client)).toHaveLength(1)
  })
})

describe('O21: the phone icon and the web badge are one number', () => {
  const NOW = Date.parse('2026-10-31T15:00:00Z')
  const th = (id: string, over: Record<string, unknown> = {}) => ({ id, notify: 'all', archived: false, ...over })
  const card = (id: string, thread_id: string, state = 'pending', expires_at = '2026-10-31T16:00:00Z') => ({
    id,
    thread_id,
    state,
    expires_at,
  })

  function both() {
    const native: number[] = []
    const web: Array<number | 'clear'> = []
    const store = createStore(() => ({
      ...initialClientState(),
      connection: 'online' as const,
      readySeq: 1,
      cards: [] as unknown[],
      unread: {} as Record<string, number>,
      threads: [] as unknown[],
    }))
    const client = { store } as unknown as TalosClient
    const nativeScope = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: { TalosPush: { setBadge: async (a: { count: number }) => void native.push(a.count) } },
      },
    }
    const webScope = {
      navigator: {
        setAppBadge: async (n: number) => void web.push(n),
        clearAppBadge: async () => void web.push('clear'),
      },
    }
    startNativeBadge(client, nativeScope, () => NOW)
    startReadSync(
      client,
      webScope,
      () => NOW,
      async () => null,
      () => {},
    )
    return { store, native, web }
  }

  it('open cards (any thread) + unread (minus archived and notify-off threads), identical on both', () => {
    const w = both()
    w.store.setState({
      threads: [
        th('general'),
        th('muted', { notify: 'off' }),
        th('old', { archived: true }),
        th('ny', { notify: 'needs_you' }),
      ],
      unread: { general: 2, muted: 7, old: 5, ny: 1 },
      cards: [
        card('a', 'general'),
        card('b', 'general', 'pending', '2026-10-31T14:00:00Z'), // expired
        card('c', 'general', 'resolved'),
        card('d', 'muted'),
        card('e', 'old'),
      ],
    } as never)
    // 3 open cards (a card in a muted or archived thread still waits on the owner) + unread 2 (general) + 1 (needs-you-only)
    expect(w.native.at(-1)).toBe(6)
    expect(w.web.at(-1)).toBe(6)
    expect(appBadgeCount(w.store.getState() as never, NOW)).toBe(6)
    // a thread read, a card decided: both follow
    w.store.setState({ unread: { general: 0, muted: 7, old: 5, ny: 1 }, cards: [] } as never)
    expect(w.native.at(-1)).toBe(1)
    expect(w.web.at(-1)).toBe(1)
    w.store.setState({ unread: {} } as never)
    expect(w.native.at(-1)).toBe(0)
    expect(w.web.at(-1)).toBe('clear')
  })
})

describe('O21: opening the Inbox clears its webhook items on the relay too', () => {
  it('marks the Inbox read up to the newest frame this device has, not just its last message', async () => {
    const client = setup()
    const msg = {
      id: 'm_0001',
      thread_id: 'inbox',
      author: 'agent' as const,
      kind: 'text' as const,
      text: 'hello from the inbox',
      format: 'plain' as const,
      attachments: [],
      via: 'app' as const,
      seq: 10,
      created_at: '2026-10-31T12:00:00.000Z',
    }
    // 4 webhook items arrived after the last message: seq 11..14 on the relay, so the device's newest frame is 14
    client.store.setState((s) => ({
      ...s,
      messages: { ...s.messages, inbox: [msg] },
      unread: { inbox: 5 },
      lastSeq: 14,
    }))
    const mark = vi.spyOn(client, 'markThreadRead')
    renderWith(<ThreadScreen />, client, '/t/inbox', '/t/:thread')
    await screen.findByText('hello from the inbox')
    await waitFor(() => expect(mark).toHaveBeenCalled())
    expect(mark.mock.calls.at(-1)?.[0]).toBe('inbox')
    expect(mark.mock.calls.at(-1)?.[1]).toBe(14) // 10 would leave the four items unread on the relay for good
  })
})
