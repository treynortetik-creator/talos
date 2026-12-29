// Roadmap #2 (c): Approve on a high-risk card's notification approves it once the app opens, with no second tap, and only for a tap iOS delivered (the shell's one-time token), only for the card the notification showed, and only once.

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
import { armed } from '../helpers/arm.ts'
import { makeCard, renderWith, setup } from './helpers.tsx'

const TOKEN = `${'A'.repeat(42)}Q`
const OTHER = `${'B'.repeat(42)}Q`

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

/** The shell's token store, as strict as the real one (ApproveHandoff): a token is good once, for its own card, and a token the shell did not make gets nothing. */
function fakeShell() {
  const minted = new Map<string, { card: string; shown: string }>()
  const claims: Array<{ nonce: string; card: string }> = []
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
      },
    },
  }
  return {
    mint: (nonce: string, card: string, shown: string) => minted.set(nonce, { card, shown }),
    claims,
    claimApprove,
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
    await screen.findByTestId('push-approved')
    expect(sent(client)).toHaveLength(1)
    expect(sent(client)[0]).toMatchObject({ card_id: card.id, action: 'primary', payload_hash: card.payload_hash })
    expect(sent(client)[0]).not.toHaveProperty('always')
    expect(shell.claims).toEqual([{ nonce: TOKEN, card: card.id }])
    client.store.setState((st) => ({ ...st, cards: [card] }))
    act(() => client.emit('card.update', { card_id: card.id, state: 'pending', reason: 'resolve_rejected' }))
    expect((await screen.findByRole('alert')).textContent).toContain("“Delete” didn't get through")
  })
})

describe('nothing else sends', () => {
  it('a device the Mac never confirmed cannot approve', async () => {
    const card = highCard()
    const { client } = tapped(card)
    client.store.setState({ devicePinned: false })
    fakeClock()
    open(card, client)
    await advance(PUSH_APPROVE_READY_MS + 1000)
    expect(screen.getByRole('alert')).toBeTruthy()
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
})

describe('the approval binds what the notification showed', () => {
  it('words that do not match what the notification displayed: the card opens, nothing sent', async () => {
    const card = highCard()
    const { client } = tapped(card, { shown: shownHash('Delete nothing\nButton: Delete', 'General') })
    open(card, client)
    await primaryFocused('Delete')
    expect(sent(client)).toHaveLength(0)
  })

  it.each([
    [
      'already resolved',
      {
        state: 'resolved',
        resolution: { action: 'primary', at: '2026-10-28T08:41:00.000Z', edited: false, payload_hash: 'sha256:x' },
      },
      'not_pending',
    ],
    ['expired', { expires_at: '2020-01-01T00:00:00.000Z' }, 'expired'],
  ])('a card %s is never sent', async (_n, over, why) => {
    const card = highCard(over)
    const { client, shell } = tapped(card)
    fakeClock()
    open(card, client)
    await advance(400)
    expect(pushApproveRefusal(card, { config: config(client), nowMs: Date.now() })).toBe(why)
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
    expect(shell.claimApprove).not.toHaveBeenCalled()
    expect(sent(client)).toHaveLength(0)
  })

  it('an altered card (its hash does not match) is never sent', async () => {
    const card = { ...highCard(), body: 'Removes something else.' }
    const { client } = tapped(card)
    fakeClock()
    open(card, client)
    screen.getByRole('alert')
    await advance(400)
    expect(pushApproveRefusal(card, { config: config(client), nowMs: Date.now() })).toBe('altered')
    expect(sent(client)).toHaveLength(0)
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['low risk', { risk: 'low' }, 'not_high'],
    ['a kind that leaves the app (publish)', { kind: 'publish' }, 'kind'],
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
    armed(screen.getByRole('button', { name: 'Delete' })).click()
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
})

describe('when the page cannot sign, the card stays armed with a clear line', () => {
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
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.queryByTestId('push-approving')).toBeNull()
    const button = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(document.activeElement).toBe(button)
    expect(sent(client)).toHaveLength(0)
  })
})

describe('a tap that launched the app waits for the page to be ready (review R1-1)', () => {
  const notReady = (client: FakeClient) => {
    const cfg = config(client)
    client.store.setState((s) => ({ ...s, connection: 'connecting', devicePinned: false, config: null }))
    return () => client.store.setState((s) => ({ ...s, connection: 'online', devicePinned: true, config: cfg }))
  }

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
