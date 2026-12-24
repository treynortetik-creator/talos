// After an answer the card says what the owner pressed: while the Mac takes it (Stopping, Sending, Asking for changes), in the
// one-line result, and on Home. A failure is red, gives its reason at once, and offers Try again when asking again is safe.
import type { CardT } from '@talos-app/protocol'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { collapseLine } from '../../src/features/cards/logic.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { clockTime } from '../../src/lib/format.ts'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

beforeEach(() => useSession.setState({ status: 'authed' }))

const at = '2026-10-28T08:41:00.000Z'
const o = { agent: 'Talos', nowMs: Date.parse(at) + 60_000 }
const res = (action: string) => ({ action, at, edited: false, payload_hash: 'sha256:x' })
const words = (over: Record<string, unknown>) => collapseLine(makeCard(over), o)

describe('the result line says what the pressed button meant', () => {
  it.each([
    ['Deny', `✕ Denied ${clockTime(at)}`],
    ['Decline', `✕ Declined ${clockTime(at)}`],
    ['Reject', `✕ Rejected ${clockTime(at)}`],
    ['Dismiss', `✕ Dismissed ${clockTime(at)}`],
    ['Stop deploy', `✕ Stopped ${clockTime(at)}`],
    ["Don't send", `✕ Not sent ${clockTime(at)}`],
    ['Don\u2019t send', `✕ Not sent ${clockTime(at)}`],
    ['Not now', `✕ You chose: Not now ${clockTime(at)}`],
    ['Kill draft', `✕ Killed ${clockTime(at)}`],
    ['Cancel', `✕ Cancelled ${clockTime(at)}`],
    // not a refusal, so no cross
    ['Keep waiting', `✓ You chose: Keep waiting ${clockTime(at)}`],
  ])('%s', (kill_label, line) => {
    expect(words({ kill_label, state: 'done', resolution: res('kill') })).toBe(line)
  })

  const ok = { ok: true, text: 'ok', at }

  it('Allow once on a deploy or publish card says what was tapped, not that it deployed', () => {
    for (const kind of ['deploy', 'publish', 'message', 'generic']) {
      const over = { kind, primary_label: 'Allow once', kill_label: 'Deny', state: 'done', result: ok }
      expect(words({ ...over, resolution: res('primary') })).toBe(`✓ Allowed ${clockTime(at)}`)
      expect(words(over)).not.toContain('Allowed')
    }
  })

  it.each([
    ['Deny', 'Denied'],
    ["Don't send", 'Not sent'],
    ['Not now', 'Declined'],
    ['Retry', 'Answered'],
  ])('Home: %s reads %s', (kill_label, word) => {
    const now = new Date().toISOString()
    const card = makeCard({ title: 'One', kill_label, state: 'done', resolution: { ...res('kill'), at: now } })
    renderWith(<HomeScreen />, setup({ cards: [card] }))
    const row = screen.getAllByText('One')[0]?.closest('button')
    expect(row?.querySelector('span.uppercase')?.textContent).toBe(word)
  })
})

describe('a failed card', () => {
  const failed = (over: Record<string, unknown> = {}) =>
    makeCard({
      title: 'Write to the venue',
      state: 'failed',
      resolution: res('primary'),
      result: { ok: false, text: 'The mail server refused it.', at },
      ...over,
    })
  const show = (card: CardT) => {
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    return client
  }
  const lineClass = () => screen.getByTestId('collapse-line').className.split(' ')

  it.each(['failed', 'done'])('state %s: red line, and the reason is there without opening it, once', async (state) => {
    show(failed({ state }))
    expect(lineClass()).toContain('text-danger')
    expect(lineClass()).not.toContain('text-text')
    expect(screen.getByText('The mail server refused it.')).toBeTruthy()
    await userEvent.click(armed(screen.getByTestId('collapse-line')))
    expect(screen.getAllByText('The mail server refused it.')).toHaveLength(1)
  })

  it('a success, a refusal and an unknown outcome are not red', () => {
    for (const c of [
      makeCard({ state: 'done', resolution: res('primary'), result: { ok: true, text: 'ok', at } }),
      makeCard({ state: 'done', resolution: res('kill') }),
      makeCard({ state: 'resolved', resolution: res('primary') }),
      makeCard({ state: 'expired' }),
    ]) {
      show(c)
      expect(lineClass()).not.toContain('text-danger')
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      cleanup()
    }
  })

  it('Try again sends one message that names neither the card\u2019s id nor its title or reason, and asks for a new card', async () => {
    const card = failed()
    const client = show(card)
    const button = screen.getByRole('button', { name: 'Try again' })
    expect(button.className).toBe(outlineClass())
    await userEvent.dblClick(button)
    expect(await screen.findByText('Asked Talos to try again.')).toBeTruthy()
    const sent = client.sent.filter((f) => f.type === 'message')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ thread_id: card.thread_id })
    expect(sent[0]?.text).toBe(
      'That failed. Check whether any of it ran, then ask me again before you try it once more.',
    )
    expect(client.sent.filter((f) => String(f.type).startsWith('card'))).toEqual([])
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('a failed permission card keeps the raw answer in Details, but not the words that stop a second try', async () => {
    const over = { kind: 'permission', result: { ok: false, text: 'spawn python3 ENOENT', at } }
    show(failed(over))
    expect(screen.getByRole('article').textContent).toContain('Open Details to see what happened.')
    expect(screen.getByRole('article').textContent).not.toContain('ENOENT')
    await userEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByRole('article').textContent).toContain('ENOENT')
    const text = 'It may still have gone through, so check before you try again.'
    show(failed({ ...over, result: { ok: false, ran: 'unknown', text, at } }))
    expect(screen.getAllByRole('article').at(-1)?.textContent).toContain(text)
  })

  /** The look of Ask again on an expired card, which Try again shares. */
  function outlineClass() {
    const card = makeCard({ state: 'expired' })
    const { container, unmount } = renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
    const c = container.querySelector('[data-testid="ask-again"]')?.className
    unmount()
    return c
  }

  it('says why when the message could not go, and keeps the button', async () => {
    const card = failed()
    const client = show(card)
    vi.spyOn(client, 'sendMessage').mockRejectedValue(new Error("You're offline."))
    await userEvent.click(armed(screen.getByRole('button', { name: 'Try again' })))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe("You're offline."))
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it.each([
    [
      'the Mac cannot say whether it ran',
      {
        result: {
          ok: false,
          text: 'This may not have reached your agent. Check before asking again.',
          at,
          ran: 'unknown',
        },
      },
    ],
    [
      'an app request with Apps off',
      { kind: 'app_action', result: { ok: false, text: 'Apps are turned off. Nothing ran.', at, ran: false } },
    ],
    ['a card the bridge made', { kind: 'permission', primary_label: 'Allow', kill_label: 'Deny' }],
    ['a card the owner refused', { resolution: res('kill') }],
  ])('%s: red, with the reason once, but no Try again', async (_n, over) => {
    const card = failed(over)
    show(card)
    expect(lineClass()).toContain('text-danger')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    const why = card.kind === 'permission' ? 'Open Details to see' : (card.result?.text ?? 'no reason')
    expect(screen.getAllByText(new RegExp(why))).toHaveLength(1)
  })
})
