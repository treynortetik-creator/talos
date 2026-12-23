// Issue 2374 (UI audit): a folded text says how much is hidden, "Ends with:" only when the call does not fit its box, one row
// style for the facts, no thread name on a card in its own thread, and no "View details" that opens nothing.
import { composePermissionCard } from '@talos-app/protocol'
import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { makeCard, renderWith, setup } from './helpers.tsx'

const draw = (over: Record<string, unknown> = {}) => {
  const card = makeCard(over)
  return renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
}
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')
const body = () => screen.getByTestId('card-body')

/** jsdom has no layout: give the elements that match a drawn size. */
const layout = (is: (el: Element) => boolean, size: { scroll: number; client: number }) => {
  for (const [name, v] of [
    ['scrollHeight', size.scroll],
    ['clientHeight', size.client],
  ] as const)
    vi.spyOn(Element.prototype, name, 'get').mockImplementation(function (this: Element) {
      return is(this) ? v : 0
    })
}
/** Text drawn as one 20 px line per block, 30 px apart: the rectangles a browser reports for each text node. */
const drawnLines = () => {
  const original = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value(this: Range) {
      const li = this.startContainer.parentElement?.closest('li')
      const i = li ? Array.from(li.parentElement?.children ?? []).indexOf(li) : 0
      return [{ top: i * 30, bottom: i * 30 + 20, width: 50, height: 20 }]
    },
  })
  return () => {
    if (original) Object.defineProperty(Range.prototype, 'getClientRects', original)
    else Reflect.deleteProperty(Range.prototype, 'getClientRects')
  }
}
let undo = () => {}
afterEach(() => {
  undo()
  undo = () => {}
  vi.restoreAllMocks()
})

describe('CD15: a long text says how much is hidden', () => {
  it('names the number of hidden lines on the link, and Show less folds it again', () => {
    draw({ body: lines(26) })
    expect(body().className).toContain('line-clamp-12')
    fireEvent.click(screen.getByRole('button', { name: 'Show all, 14 more lines' }))
    expect(body().className).not.toContain('line-clamp')
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(screen.getByRole('button', { name: 'Show all, 14 more lines' })).toBeTruthy()
  })

  it('formatted text is cut under its 12th drawn line, with a fade, and counts the rest', () => {
    undo = drawnLines()
    const items = Array.from({ length: 20 }, (_, i) => `- item ${i}`).join('\n')
    draw({ kind: 'decision', destination: [], body: items, body_format: 'markdown' })
    expect(body().style.maxHeight).toBe('350px') // the bottom of line 12: 11 * 30 + 20
    expect(body().className).toContain('overflow-hidden')
    expect(body().className).toContain('mask-image')
    fireEvent.click(screen.getByRole('button', { name: 'Show all, 8 more lines' }))
    expect(body().style.maxHeight).toBe('')
    expect(body().className).not.toContain('mask-image')
  })
})

describe('CD09: "Ends with:" only when the call is longer than what its box shows', () => {
  const permission = (input_preview: string, over: Record<string, unknown> = {}) => {
    const card = composePermissionCard({
      request: { request_id: 'abcde', tool_name: 'Bash', description: 'Look', input_preview },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      thread_id: 'general',
      now: Date.now() - 1000,
      client_version: '2.1.312',
      ...over,
    })
    renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
    return card
  }

  it('one character more is cut in the box, so its end is shown', () => {
    permission(`${'x'.repeat(157)}END!`)
    expect(screen.getByTestId('permission-preview').textContent).not.toContain('END!')
    expect(screen.getByTestId('permission-tail').textContent).toContain('END!')
  })

  it('a card that cannot be allowed keeps the end when its box scrolls', () => {
    layout((el) => el.matches('[data-testid="permission-call"]'), { scroll: 900, client: 320 })
    permission('ls', { repeated: true })
    expect(screen.getByTestId('permission-tail').textContent).toContain('ls')
  })

  it.each([
    ['fits', 300, false],
    ['scrolls', 301, true],
  ])('the Details sheet: the call area %s', (_n, scroll, shown) => {
    layout((el) => el.matches('[data-testid="approval-scroll"]'), { scroll, client: 300 })
    permission('ls')
    fireEvent.click(screen.getByTestId('permission-open'))
    const sheet = within(screen.getByTestId('approval-sheet'))
    expect(sheet.getByTestId('permission-call').textContent).toBe('ls')
    expect(sheet.queryByTestId('permission-tail') !== null).toBe(shown)
  })
})

describe('CD35: the ... menu', () => {
  const menu = () => fireEvent.click(screen.getByRole('button', { name: /^More actions for/ }))

  it('has no View details when the card has nothing more to show', () => {
    draw()
    menu()
    expect(screen.queryByRole('menuitem', { name: 'View details' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeTruthy()
  })

  it('keeps View details for a card with a payload, and it opens it', () => {
    draw({ payload: { n: 1 } })
    menu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'View details' }))
    expect(screen.getByTestId('card-details').textContent).toContain('"n": 1')
  })
})
