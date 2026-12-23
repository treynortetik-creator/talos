// The phone layout of a card that can be approved (rules 1-7): what the buttons are, say and are called. A computer is unchanged.

import { ALWAYS_ALLOW_2_FEATURE, ALWAYS_ALLOW_FEATURE, type CardT } from '@talos-app/protocol'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'
import { phoneWidth, restoreWidth } from './phoneWidth.ts'

beforeEach(() => phoneWidth(true))
afterEach(restoreWidth)

const show = (over: Record<string, unknown> = {}, features = [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_2_FEATURE]) => {
  const card: CardT = makeCard({
    kind: 'purchase',
    title: 'Pay for 4 nights at Casa do Largo',
    primary_label: 'Pay €612.00',
    kill_label: 'Kill booking',
    ...over,
  })
  const client = setup({ cards: [card] })
  client.store.setState((s) => ({ ...s, presence: { ...s.presence, features } }))
  const view = renderWith(<LiveCard id={card.id} />, client)
  return { card, client, ...view }
}
/** The visible words of each button row, row by row. */
const rows = () =>
  [...document.querySelectorAll('[data-card-row]')].map((r) =>
    [...r.querySelectorAll('button')].map((b) => b.textContent),
  )
const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

describe('a card on a phone', () => {
  it('offers no Always Allow from a bridge that does not read it', () => {
    show({}, [])
    expect(rows()[1]).toEqual(['Allow'])
  })

  it('says under the buttons what Always Allow covers, and speaks it with the button', () => {
    show()
    const covers = screen.getByTestId('card-always-covers')
    expect(covers.textContent).toBe('Always Allow covers every purchase.')
    expect(screen.getByRole('button', { name: 'Always Allow' }).getAttribute('aria-describedby')).toBe(covers.id)
  })

  it('keeps the target in the spoken names', () => {
    show()
    expect(screen.getByRole('button', { name: 'Allow: Pay €612.00' }).textContent).toBe('Allow')
    expect(screen.getByRole('button', { name: 'Deny: Kill booking' }).textContent).toBe('Deny')
  })

  it.each([
    ['Pay for 4 nights', 'Pay €612.00', true],
    ['Pay €612 for 4 nights', 'Pay €61', true],
    ['Deploy the web app', 'Deploy to prod', true],
    ['Pay €612.00 for 4 nights', 'Pay €612.00', false],
  ])('title "%s" with label "%s": the label line is shown: %s', (title, label, shown) => {
    show({ title, primary_label: label })
    expect(screen.queryByTestId('card-action-label')?.textContent ?? null).toBe(shown ? label : null)
  })

  it('a delete card gets the same row, with its label as words above it and no red Delete button', () => {
    show({ kind: 'generic', title: 'Old drafts', primary_label: 'Delete 4 drafts' })
    expect(rows()[1]).toEqual(['Always Allow', 'Allow'])
    expect(screen.getByTestId('card-action-label').textContent).toBe('Delete 4 drafts')
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull()
  })

  it('an edit in progress says so on the button', async () => {
    const user = userEvent.setup()
    show()
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.type(screen.getByDisplayValue('Re: Saturday booking'), ' at noon')
    expect(screen.getByRole('button', { name: 'Allow edited: Pay €612.00 (before your edit)' }).textContent).toBe(
      'Allow edited',
    )
    expect(screen.getByRole('button', { name: 'Cancel edit' })).toBeTruthy()
  })

  it('one tap by keyboard allows, and a second tap sends nothing more', async () => {
    const user = userEvent.setup()
    const { client } = show()
    const allow = screen.getByRole('button', { name: 'Allow: Pay €612.00' })
    allow.focus()
    armed(allow)
    await user.keyboard('{Enter}')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
  })

  it('loses its buttons when another device answers it', () => {
    const { card, client } = show()
    client.store.setState(
      (s) =>
        ({
          ...s,
          cards: [
            { ...card, state: 'resolved', resolution: { action: 'primary', at: card.created_at, edited: false } },
          ],
        }) as typeof s,
    )
    return waitFor(() => expect(document.querySelector('[data-card-row]')).toBeNull())
  })

  it('an altered card has no buttons', () => {
    show({ payload_hash: `sha256:${'1'.repeat(64)}` })
    expect(screen.queryByRole('button', { name: /Allow/ })).toBeNull()
  })

  it.each(['decision', 'config'])('a %s card keeps its own buttons', (kind) => {
    show({ kind, primary_label: 'Go with A' })
    expect(rows()).toEqual([])
    expect(screen.getByRole('button', { name: 'Go with A' })).toBeTruthy()
  })
})
