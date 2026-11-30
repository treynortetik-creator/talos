// Roadmap #2 (c): Approve on a high-risk card's notification approves it once the app opens, with no second tap, and only
// for a tap iOS delivered (the shell's one-time token), only for the card the notification showed, and only once.
import {
  type AgentConfigT,
  type CardT,
  CLI_FIELD_KEY,
  cardNotice,
  noticeSubtitle,
  shownHash,
} from '@talos-app/protocol'
import { act, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { armCard, armToken, resetArmForTests } from '../../src/features/cards/arm.tsx'
import { CardDeepLink } from '../../src/features/cards/CardDeepLink.tsx'
import {
  type NativeApproveClaim,
  PUSH_APPROVE_CLAIM_MS,
  PUSH_APPROVE_READY_MS,
  type PushApproveDeps,
  pushApproveRefusal,
  resetPushApproveForTests,
  runPushApprove,
} from '../../src/features/cards/pushApprove.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { onNativePushAction } from '../../src/lib/nativePush.ts'
import { makeCard, renderWith, setup } from './helpers.tsx'

const TOKEN = 'A'.repeat(42) + 'Q'
const OTHER = 'B'.repeat(42) + 'Q'

/** A plain high-risk approval card the notification shows whole (no destination, payload or attachment). */
const highCard = (over: Record<string, unknown> = {}) =>
  makeCard({
    kind: 'decision',
    risk: 'high',
    title: 'Delete the old builds',
    destination: [],
    body: 'Removes 14 build folders under /home/alex/builds.',
    fields: [],
    primary_label: 'Delete',
    kill_label: 'Keep them',
    ...over,
  })

/** What the notification on the phone displayed for `card`, hashed the way the shell hashes it. */
const shownFor = (card: CardT, config: AgentConfigT) =>
  shownHash(cardNotice(card).text, noticeSubtitle(card.thread_id, config))

/**
 * The shell's token store, as strict as the real one (ApproveHandoff): a token is good once, for its own card, and a token
 * the shell did not make gets nothing.
 */
function fakeShell() {
  const minted = new Map<string, { card: string; shown: string }>()
  const claims: Array<{ nonce: string; card: string }> = []
  const listeners: Array<(e: unknown) => void> = []
  const claimApprove = vi.fn(async (o: { nonce: string; card: string }) => {
    claims.push(o)
    const m = minted.get(o.nonce)
    minted.delete(o.nonce)
    return m && m.card === o.card ? { shown: m.shown } : {}
  })
  const g = globalThis as Record<string, unknown>
  g.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'ios',
    Plugins: {
      TalosPush: {
        claimApprove,
        addListener: (_n: string, cb: (e: unknown) => void) => {
          listeners.push(cb)
          return { remove: () => {} }
        },
      },
    },
  }
  return {
    mint: (nonce: string, card: string, shown: string) => minted.set(nonce, { card, shown }),
    claims,
    claimApprove,
    fire: (e: unknown) => {
      for (const l of listeners) l(e)
    },
  }
}

const sent = (c: FakeClient) => c.sent.filter((f) => f.type === 'card.resolve')
const config = (c: FakeClient) => c.store.getState().config as AgentConfigT

const open = (card: CardT, client: FakeClient) =>
  renderWith(
    <StrictMode>
      <CardDeepLink />
    </StrictMode>,
    client,
    `/card/${card.id}`,
    '/card/:id',
  )

/** A high-risk card in the store, the shell holding a token for its notification Approve, and the card armed with it. */
function tapped(card: CardT, opts: { shown?: string; nonce?: string } = {}) {
  const client = setup({ cards: [card] })
  const shell = fakeShell()
  const nonce = opts.nonce ?? TOKEN
  shell.mint(nonce, card.id, opts.shown ?? shownFor(card, config(client)))
  armCard(card.id, Date.now(), nonce)
  return { client, shell }
}

const primaryFocused = (label: string) =>
  waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: label })))

beforeEach(() => {
  resetArmForTests()
  resetPushApproveForTests()
})
afterEach(() => {
  vi.useRealTimers()
  delete (globalThis as Record<string, unknown>).Capacitor
  resetArmForTests()
  resetPushApproveForTests()
})

describe('a notification Approve with the shell token approves at once', () => {
  it('sends one owner-signed card.resolve primary for the hash of the card as shown, and says Approved', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    open(card, client)
    const line = await screen.findByTestId('push-approved')
    expect(line.textContent).toBe('Approved · Delete the old builds')
    expect(sent(client)).toHaveLength(1)
    expect(sent(client)[0]).toMatchObject({ card_id: card.id, action: 'primary', payload_hash: card.payload_hash })
    expect(sent(client)[0]).not.toHaveProperty('always')
    expect(shell.claims).toEqual([{ nonce: TOKEN, card: card.id }])
    // no card approval has an Undo today, so none is offered
    expect(screen.queryByRole('button', { name: /undo/i })).toBeNull()
  })

  it('says Approved only once the Mac has said yes: not while it waits, and never beside a failed or denied card', async () => {
    const at = new Date().toISOString()
    const approved: NonNullable<CardT['resolution']> = {
      action: 'primary',
      at,
      edited: false,
      payload_hash: highCard().payload_hash,
    }
    const answers: Array<[Partial<CardT>, boolean]> = [
      [{ state: 'resolved', resolution: approved }, true],
      [{ state: 'failed', result: { ok: false, ran: false, text: 'Nothing ran', at } }, false],
      [{ state: 'done', resolution: approved, result: { ok: false, text: 'It broke', at } }, false],
      [{ state: 'done', resolution: { ...approved, action: 'kill' } }, false],
      [{ state: 'expired' }, false],
    ]
    for (const [mac, says] of answers) {
      resetArmForTests()
      resetPushApproveForTests()
      const card = highCard()
      const { client } = tapped(card)
      // as the real client: the relay takes the frame, and the card stays pending until the Mac answers
      const relayTook = vi.fn(async () => {})
      client.resolveCard = relayTook
      const view = open(card, client)
      await screen.findByText(/waiting for .* to confirm/)
      expect(relayTook).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('push-approved')).toBeNull()
      act(() =>
        client.store.setState((s) => ({ cards: s.cards.map((c) => (c.id === card.id ? { ...c, ...mac } : c)) })),
      )
      if (says) expect(screen.getByTestId('push-approved').textContent).toBe('Approved · Delete the old builds')
      else expect(screen.queryByTestId('push-approved')).toBeNull()
      view.unmount()
    }
  })

  it('a high-risk generic card is approved the same way (permission cards are always low risk and keep their own Approve)', async () => {
    const card = highCard({ kind: 'generic', title: 'Run the cleanup job', primary_label: 'Run' })
    expect(cardNotice(card).complete).toBe(true)
    const { client } = tapped(card)
    open(card, client)
    await screen.findByTestId('push-approved')
    expect(sent(client)).toHaveLength(1)
  })

  it('the token arrives with the tap event the shell sends, and only from it', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    const shell = fakeShell()
    shell.mint(TOKEN, card.id, shownFor(card, config(client)))
    const nav = vi.fn((_path: string, opts?: { arm?: string; approve?: string }) => {
      if (opts?.arm) armCard(opts.arm, Date.now(), opts.approve)
    })
    const off = onNativePushAction(nav)
    shell.fire({ action: 'approve', navigate: `/card/${card.id}`, approve: TOKEN })
    expect(nav).toHaveBeenCalledWith(`/card/${card.id}`, { arm: card.id, approve: TOKEN })
    open(card, client)
    await screen.findByTestId('push-approved')
    expect(sent(client)).toHaveLength(1)
    off()
  })
})

describe('nothing else sends', () => {
  it('a plain tap (Open, the default action) carries no token: the card only opens', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    const shell = fakeShell()
    const nav = vi.fn()
    onNativePushAction(nav)
    shell.fire({ action: 'open', navigate: `/card/${card.id}`, approve: TOKEN })
    expect(nav).toHaveBeenCalledWith(`/card/${card.id}`)
    open(card, client)
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })

  it('an Approve arm with no token (an older shell, a non-card category) only focuses the button', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    const shell = fakeShell()
    armCard(card.id)
    open(card, client)
    await primaryFocused('Delete')
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })

  it('a token the shell did not make (page content, a forged event) is refused by the shell: focus only', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    resetArmForTests()
    armCard(card.id, Date.now(), OTHER)
    open(card, client)
    await primaryFocused('Delete')
    expect(shell.claims).toEqual([{ nonce: OTHER, card: card.id }])
    expect(sent(client)).toHaveLength(0)
  })

  it('a malformed token in the tap event is dropped before it reaches the arm', () => {
    const shell = fakeShell()
    const nav = vi.fn()
    onNativePushAction(nav)
    const id = 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6'
    for (const approve of ['short', `${TOKEN}x`, 42, null, 'A'.repeat(42) + '/'])
      shell.fire({ action: 'approve', navigate: `/card/${id}`, approve })
    for (const call of nav.mock.calls) expect(call[1]).toEqual({ arm: id })
  })

  it('a deep link or URL never arms, so it never even asks the shell', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    const shell = fakeShell()
    shell.mint(TOKEN, card.id, shownFor(card, config(client)))
    renderWith(<CardDeepLink />, client, `/card/${card.id}?arm=primary&approve=${TOKEN}`, '/card/:id')
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })
})

describe('the approval binds what the notification showed', () => {
  it('words that do not match what the notification displayed: the card opens, nothing sent', async () => {
    const card = highCard()
    const { client } = tapped(card, { shown: shownHash('Delete nothing\nButton: Delete', 'General') })
    open(card, client)
    await primaryFocused('Delete')
    expect(sent(client)).toHaveLength(0)
  })

  it('a card that changed after the shell answered is judged as it is now', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    const changed = highCard({ id: card.id, body: 'Removes everything under /home/alex.' })
    const claim = vi.fn(async (): Promise<NativeApproveClaim> => {
      client.store.setState((s) => ({ ...s, cards: [changed] }))
      return { ok: true, shown: shownFor(card, config(client)) }
    })
    const d = deps(client, claim)
    expect(await runPushApprove(TOKEN, card.id, d)).toEqual({ kind: 'open', why: 'shown_mismatch' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('a card that is gone opens the plain notice and sends nothing', async () => {
    const card = highCard()
    const client = setup({ cards: [] })
    const shell = fakeShell()
    shell.mint(TOKEN, card.id, shownHash('x'))
    armCard(card.id, Date.now(), TOKEN)
    renderWith(<CardDeepLink />, client, `/card/${card.id}`, '/card/:id')
    expect(screen.getByText(/no longer here/)).toBeTruthy()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })

  it.each([
    [
      'already resolved',
      {
        state: 'resolved',
        resolution: { action: 'primary', at: '2026-10-28T08:41:00.000Z', edited: false, payload_hash: 'sha256:x' },
      },
    ],
    ['expired', { expires_at: '2020-01-01T00:00:00.000Z' }],
  ])('a card %s is never sent', async (_n, over) => {
    const card = highCard(over)
    const { client, shell } = tapped(card)
    open(card, client)
    await act(async () => {})
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull())
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })

  it('an altered card (its hash does not match) is never sent', async () => {
    const original = highCard()
    const card = { ...original, body: 'Removes something else.' }
    const { client } = tapped(card)
    open(card, client)
    screen.getByRole('alert')
    await act(async () => {})
    expect(sent(client)).toHaveLength(0)
  })

  it.each<[string, Record<string, unknown>, string]>([
    [
      'already resolved',
      {
        state: 'resolved',
        resolution: { action: 'primary', at: '2026-10-28T08:41:00.000Z', edited: false, payload_hash: 'sha256:x' },
      },
      'not_pending',
    ],
    ['expired', { expires_at: '2020-01-01T00:00:00.000Z' }, 'expired'],
    ['low risk', { risk: 'low' }, 'not_high'],
    ['a kind that leaves the app (publish)', { kind: 'publish' }, 'kind'],
    ['a card with a destination', { destination: [{ label: 'To', value: 'alex@example.com' }] }, 'not_whole'],
    ['a card with a hidden payload', { payload: { x: 1 } }, 'not_whole'],
  ])('%s: refused', (_n, over, why) => {
    const client = setup()
    expect(pushApproveRefusal(highCard(over), { config: config(client), nowMs: Date.now() })).toBe(why)
  })
})

describe('app-only cards never auto-send from the notification', () => {
  it.each<[string, Record<string, unknown>]>([
    ['cli_card', { fields: [{ key: CLI_FIELD_KEY, label: 'Runs', value: 'talos-app x', editable: false }] }],
    ['permission_mode', { kind: 'config', payload: { permission_mode: { mode: 'plan' } } }],
    ['update_resend', { kind: 'config', payload: { update_resend: { ids: [] } } }],
    ['session_error', { kind: 'config', payload: { session_error: { thread: 'general' } } }],
    ['peer_address', { kind: 'config', payload: { peer_address: { peer: 'p', url: 'https://example.com' } } }],
    // even a payload marker on a kind a notification could approve
    ['a marker on a decision card', { payload: { permission_mode: { mode: 'plan' } } }],
  ])('%s', async (_n, over) => {
    const card = highCard(over)
    const client = setup({ cards: [card] })
    expect(pushApproveRefusal(card, { config: config(client), nowMs: Date.now() })).toBe('app_only')
    const claim = vi.fn(async (): Promise<NativeApproveClaim> => ({ ok: true, shown: shownFor(card, config(client)) }))
    expect(await runPushApprove(TOKEN, card.id, deps(client, claim))).toEqual({ kind: 'open', why: 'app_only' })
    expect(claim).not.toHaveBeenCalled()
  })
})

describe('one send per tap', () => {
  it('a StrictMode double mount and a second view of the card send once', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    open(card, client)
    open(card, client)
    await screen.findAllByTestId('push-approved')
    await act(async () => {})
    expect(sent(client)).toHaveLength(1)
    expect(shell.claims).toHaveLength(1)
  })

  it('the same tap delivered again (a replaced web view, a retry) is not sent again', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    const first = open(card, client)
    await screen.findByTestId('push-approved')
    first.unmount()
    // the card is back to pending on this page (say the Mac's answer has not come), and the shell re-delivers the tap
    client.store.setState((s) => ({ ...s, cards: [card] }))
    armCard(card.id, Date.now(), TOKEN)
    open(card, client)
    await primaryFocused('Delete')
    expect(sent(client)).toHaveLength(1)
    expect(shell.claims).toHaveLength(1)
  })

  it('a visit that cannot run it (the owner already tapping) spends the token arm, so a later visit never auto-approves (review R2-2)', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    const resolve = vi.spyOn(client, 'resolveCard').mockImplementationOnce(() => new Promise(() => {}))
    fakeClock()
    const first = open(card, client)
    // the owner taps the button before the arm delay is up: the card is busy when the arm fires
    screen.getByRole('button', { name: 'Delete' }).click()
    await advance(400)
    expect(armToken(card.id)).toBeUndefined()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    first.unmount()
    resolve.mockRestore()
    open(card, client)
    await advance(400)
    expect(screen.queryByTestId('push-approving')).toBeNull()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })

  it('the page asks the shell once per token even if the shell would answer twice', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    const claim = vi.fn(async (): Promise<NativeApproveClaim> => ({ ok: true, shown: shownFor(card, config(client)) }))
    const d = deps(client, claim)
    expect(await runPushApprove(TOKEN, card.id, d)).toEqual({ kind: 'sent' })
    expect(await runPushApprove(TOKEN, card.id, d)).toEqual({ kind: 'open', why: 'spent' })
    expect(claim).toHaveBeenCalledTimes(1)
    expect(d.send).toHaveBeenCalledTimes(1)
  })
})

describe('when the page cannot sign, the card stays armed with a clear line', () => {
  const fallback = /Not approved yet: this phone couldn't sign it from the notification\. Tap Delete to approve\./

  it('offline the whole time: it waits for the page to be ready, then falls back after the timeout', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    client.store.setState((s) => ({ ...s, connection: 'offline' }))
    fakeClock()
    open(card, client)
    await advance(400) // past the arm delay: the run has started and waits
    expect(screen.getByTestId('push-approving')).toBeTruthy()
    await advance(PUSH_APPROVE_READY_MS - 1000)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    await advance(1500)
    expect(screen.getByRole('alert').textContent).toMatch(fallback)
    expect(screen.queryByTestId('push-approving')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete' }))
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })

  it('this device never confirmed by the Mac: the same', async () => {
    const card = highCard()
    const { client } = tapped(card)
    client.store.setState((s) => ({ ...s, devicePinned: false }))
    fakeClock()
    open(card, client)
    await advance(400 + PUSH_APPROVE_READY_MS + 500)
    expect(screen.getByRole('alert').textContent).toMatch(fallback)
    expect(sent(client)).toHaveLength(0)
  })

  it('the shell cannot be asked (an older build, the native bridge gone): the same', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    shell.claimApprove.mockRejectedValueOnce(new Error('bridge gone'))
    open(card, client)
    await primaryFocused('Delete')
    expect(screen.getByRole('alert').textContent).toMatch(fallback)
    expect(sent(client)).toHaveLength(0)
  })

  it('the shell never answers the claim: after the limit it falls back with the buttons enabled, nothing sent (review R2-1)', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    shell.claimApprove.mockImplementationOnce(() => new Promise(() => {}))
    fakeClock()
    open(card, client)
    await advance(400)
    expect(shell.claimApprove).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('push-approving')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(true)
    await advance(PUSH_APPROVE_CLAIM_MS + 500)
    expect(screen.getByRole('alert').textContent).toMatch(fallback)
    expect(screen.queryByTestId('push-approving')).toBeNull()
    const button = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(document.activeElement).toBe(button)
    expect(sent(client)).toHaveLength(0)
  })

  it('the device key cannot be read or used (locked): the same, and a manual tap then sends', async () => {
    const card = highCard()
    const { client } = tapped(card)
    const resolve = vi
      .spyOn(client, 'resolveCard')
      .mockRejectedValueOnce(new DOMException('The key is not available', 'InvalidAccessError'))
    open(card, client)
    await primaryFocused('Delete')
    expect(screen.getByRole('alert').textContent).toMatch(fallback)
    expect(screen.queryByTestId('push-approved')).toBeNull()
    resolve.mockRestore()
    screen.getByRole('button', { name: 'Delete' }).click()
    await waitFor(() => expect(sent(client)).toHaveLength(1))
  })
})

describe('a tap that launched the app waits for the page to be ready (review R1-1)', () => {
  const notReady = (client: FakeClient) => {
    const cfg = config(client)
    client.store.setState((s) => ({ ...s, connection: 'connecting', devicePinned: false, config: null }))
    return () => client.store.setState((s) => ({ ...s, connection: 'online', devicePinned: true, config: cfg }))
  }

  it('cold launch: not ready at first, ready two seconds later: exactly one send, no fallback', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    const ready = notReady(client)
    fakeClock()
    open(card, client)
    await advance(400)
    expect(screen.getByTestId('push-approving')).toBeTruthy()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    await advance(2000)
    act(() => ready())
    vi.useRealTimers() // the send signs with WebCrypto, which needs the real event loop
    await screen.findByTestId('push-approved')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sent(client)).toHaveLength(1)
    expect(shell.claims).toHaveLength(1)
  })

  it('two views, a StrictMode double mount and the same tap delivered again, all while it waits: one send', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    const ready = notReady(client)
    fakeClock()
    open(card, client)
    await advance(400)
    armCard(card.id, Date.now(), TOKEN) // the shell hands the page the same tap again
    open(card, client)
    await advance(400)
    expect(screen.getAllByTestId('push-approving')).toHaveLength(2)
    act(() => ready())
    vi.useRealTimers()
    await waitFor(() => expect(screen.getAllByTestId('push-approved')).toHaveLength(2))
    expect(sent(client)).toHaveLength(1)
    expect(shell.claims).toHaveLength(1)
  })

  it('the view is replaced while it waits: the new view finds the arm still there, joins the run and shows Approved', async () => {
    const card = highCard()
    const { client, shell } = tapped(card)
    const ready = notReady(client)
    fakeClock()
    const first = open(card, client)
    await advance(400)
    first.unmount()
    open(card, client)
    await advance(400)
    expect(screen.getByTestId('push-approving')).toBeTruthy()
    act(() => ready())
    vi.useRealTimers()
    await screen.findByTestId('push-approved')
    expect(sent(client)).toHaveLength(1)
    expect(shell.claims).toHaveLength(1)
  })

  it('the card changes while it waits: judged as it is when ready, so it opens and nothing is sent', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    // what the notification showed: the card's words before the change
    const shown = shownFor(card, config(client))
    const ready = notReady(client)
    const claim = vi.fn(async (): Promise<NativeApproveClaim> => ({ ok: true, shown }))
    const d = deps(client, claim)
    fakeClock()
    const run = runPushApprove(TOKEN, card.id, d)
    await vi.advanceTimersByTimeAsync(1000)
    client.store.setState((s) => ({
      ...s,
      cards: [highCard({ id: card.id, body: 'Removes everything under /home/alex.' })],
    }))
    ready()
    expect(await run).toEqual({ kind: 'open', why: 'shown_mismatch' })
    expect(d.send).not.toHaveBeenCalled()
  })

  it('the card is decided elsewhere while it waits: it opens without even asking the shell', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    const ready = notReady(client)
    const claim = vi.fn(async (): Promise<NativeApproveClaim> => ({ ok: true, shown: shownFor(card, config(client)) }))
    const d = deps(client, claim)
    fakeClock()
    const run = runPushApprove(TOKEN, card.id, d)
    await vi.advanceTimersByTimeAsync(1000)
    client.store.setState((s) => ({ ...s, cards: [{ ...card, state: 'superseded' }] }))
    ready()
    expect(await run).toEqual({ kind: 'open', why: 'not_pending' })
    expect(claim).not.toHaveBeenCalled()
    expect(d.send).not.toHaveBeenCalled()
  })

  it('never ready: falls back after the timeout, not before, and the token is used then and only then', async () => {
    const card = highCard()
    const client = setup({ cards: [card] })
    notReady(client)
    const claim = vi.fn(async (): Promise<NativeApproveClaim> => ({ ok: true, shown: 'sha256:x' }))
    const d = { ...deps(client, claim), decided: vi.fn() }
    fakeClock()
    let out: unknown = null
    void runPushApprove(TOKEN, card.id, d).then((o) => {
      out = o
    })
    await vi.advanceTimersByTimeAsync(PUSH_APPROVE_READY_MS - 1)
    expect(out).toBeNull()
    expect(d.decided).not.toHaveBeenCalled()
    // a second caller while it waits shares the run, it does not start another
    const again = runPushApprove(TOKEN, card.id, d)
    await vi.advanceTimersByTimeAsync(2)
    expect(out).toEqual({ kind: 'fallback', why: 'not_ready' })
    expect(await again).toEqual({ kind: 'fallback', why: 'not_ready' })
    expect(d.decided).toHaveBeenCalledTimes(1)
    expect(claim).not.toHaveBeenCalled()
    expect(await runPushApprove(TOKEN, card.id, d)).toEqual({ kind: 'open', why: 'spent' })
  })
})

const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

function deps(
  client: FakeClient,
  claim: PushApproveDeps['claim'],
): PushApproveDeps & { send: ReturnType<typeof vi.fn> } {
  const st = () => client.store.getState()
  return {
    claim,
    card: () => st().cards[0],
    config: () => st().config,
    nowMs: () => Date.now(),
    canSign: () => st().connection === 'online' && st().devicePinned,
    subscribe: (cb) => client.store.subscribe(cb),
    send: vi.fn(async () => {}),
  }
}
