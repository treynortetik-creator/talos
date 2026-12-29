// #2336: a button that answers does nothing for 600 ms after it appears on screen, or after it moves there without the owner
// scrolling. jsdom has no layout, so a button's place is stubbed by hand and the move is told to the module the way the
// browser would (a resize). A real-browser run is still needed for what the engine paints.
import { type CardT, composePermissionCard } from '@talos-app/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setCovered } from '../../src/features/look/idle/cover.ts'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

let t = 1000
let lag = 0
beforeEach(() => {
  t = 1000
  vi.spyOn(armClock, 'now').mockImplementation(() => t)
  vi.spyOn(armClock, 'lag').mockImplementation(() => lag)
  lag = 0
})
afterEach(() => vi.restoreAllMocks())

const settle = () => act(async () => {})
// `resolveCard` is called in the same turn as an accepted press: the frame itself goes out later, after signing
const answers = (c: FakeClient) => vi.mocked(c.resolveCard).mock.calls
const spied = (c: FakeClient) => {
  vi.spyOn(c, 'resolveCard')
  return c
}
const tap = (el: Element) => {
  fireEvent.pointerDown(el)
  fireEvent.pointerUp(el)
  fireEvent.click(el, { detail: 1 })
}
const show = (card: CardT, client = setup({ cards: [card] })) => {
  spied(client)
  renderWith(<LiveCard id={card.id} />, client)
  return client
}
const button = (name: string | RegExp) => screen.getByRole('button', { name })

/** Where `el` is drawn, as the browser would report it. `at.top` may be changed afterwards. */
function place(el: Element, top: number) {
  const at = { top }
  el.getBoundingClientRect = () =>
    ({ top: at.top, bottom: at.top + 44, left: 10, right: 110, width: 100, height: 44 }) as DOMRect
  return at
}
const resize = () => act(() => void window.dispatchEvent(new Event('resize')))

const NOW = Date.parse('2026-10-28T15:59:00.000Z')

// each case has its own id: an answer that finishes late clears the drafts of the card it answered
let made = 0
const permission = (): CardT => {
  made += 1
  const rules = [{ tool: 'Bash', content: 'git status' }]
  const c = composePermissionCard({
    request: {
      request_id: 'abcde',
      tool_name: 'Bash',
      description: 'See what changed',
      input_preview: '{"command": "git status"}',
    },
    card_id: `c_01JBF3V7Q8K2M4N6P8R0S2T4${String(made).padStart(2, '0')}`,
    thread_id: 'general',
    now: NOW,
    client_version: '2.1.312',
    deny_note: true,
    session_allow: { rules },
  })
  // Talos and the explanation both know this one, so its button says Allow
  return {
    ...c,
    session_allow: { rules, always_scope: 'general' },
    seen: { finds: [] },
    explain: { status: 'ready', tag: 'Reads files', sentence: 'Shows what changed.', mismatch: false },
  } as CardT
}

/** Draw a card; give back the client and the one press that answers with this control. */
type Case = () => { client: FakeClient; control: () => Element }
const plain = (card: CardT, name: string | RegExp, client = setup({ cards: [card] })): ReturnType<Case> => {
  show(card, client)
  return { client, control: () => button(name) }
}

const controls: [string, Case][] = [
  ['Send on an action card', () => plain(makeCard(), 'Send')],
  ['Allow', () => plain(permission(), /^Allow:/)],
]

describe.each(controls)('%s', (_name, mount) => {
  it('does nothing at 0 and 599 ms, and answers once at 600', async () => {
    const { client, control } = mount()
    const el = control()
    tap(el)
    t += ARM_MS - 1
    tap(el)
    await settle()
    expect(answers(client)).toEqual([])
    t += 1
    tap(el)
    await settle()
    expect(answers(client)).toHaveLength(1)
  })

  it('takes Enter and Space only in sight; a screen reader or switch click always counts', async () => {
    const { client, control } = mount()
    const el = control()
    const at = place(el, 100)
    resize()
    t += ARM_MS
    expect(fireEvent.keyDown(el, { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(el, { key: ' ' })).toBe(true)
    at.top = 5000
    resize()
    t += ARM_MS
    expect(fireEvent.keyDown(el, { key: 'Enter' })).toBe(false)
    expect(fireEvent.keyDown(el, { key: ' ' })).toBe(false)
    expect(answers(client)).toEqual([])
    t += ARM_MS
    fireEvent.click(el, { detail: 0 }) // VoiceOver, Switch Control: no key and no pointer before it
    await settle()
    expect(answers(client)).toHaveLength(1)
  })
})

describe('the press', () => {
  it('begun before the wait was over and released after it sends nothing', async () => {
    const client = show(makeCard())
    fireEvent.pointerDown(button('Send'))
    t += ARM_MS + 10
    fireEvent.click(button('Send'), { detail: 1 })
    await settle()
    expect(answers(client)).toEqual([])
  })
})

describe('a button that moved', () => {
  const ready = () => {
    const client = show(makeCard())
    const at = place(button('Send'), 300)
    resize() // its place is taken note of
    t += 5000
    return { client, at }
  }
  const sentAfterTap = async (client: FakeClient) => {
    tap(button('Send'))
    await settle()
    return answers(client).length
  }

  it('waits again when something moved it, seen by the resize or only by the press itself', async () => {
    for (const seen of [true, false]) {
      const { client, at } = ready()
      at.top = 360
      if (seen) resize()
      expect(await sentAfterTap(client)).toBe(0)
      t += ARM_MS
      expect(await sentAfterTap(client)).toBe(1)
      screen.getByRole('article').closest('div')?.remove()
    }
  })
})

describe('what else counts as appearing or moving', () => {
  it('an inbox item that now names another card waits again', async () => {
    const a = makeCard({ title: 'First' })
    const b = makeCard({ title: 'Other' })
    const client = spied(setup({ cards: [a, b] }))
    const item = { id: 'i1', title: 'T', summary: 's', state: 'open', card_id: a.id, actor: {} } as never
    client.store.setState((s) => ({ ...s, inbox: [item] }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ItemSheet item={item} onClose={() => {}} />
        </MemoryRouter>
      </ClientProvider>,
    )
    await screen.findByRole('button', { name: 'Send' })
    t += 5000
    act(() => client.store.setState((s) => ({ ...s, inbox: [{ ...(item as object), card_id: b.id } as never] })))
    tap(button('Send'))
    await settle()
    expect(answers(client)).toEqual([])
  })
})

describe('covers a hit test cannot judge', () => {
  it('the second tap of a double tap that wakes the idle scene does not answer', async () => {
    const client = show(makeCard({ primary_label: 'Send' }))
    place(button('Send'), 300)
    resize()
    t += 60_000
    setCovered('general')
    t += 60_000
    setCovered(null)
    t += 150
    tap(button('Send'))
    await settle()
    expect(answers(client)).toEqual([])
    t += ARM_MS
    tap(button('Send'))
    await settle()
    expect(answers(client)).toHaveLength(1)
  })
})
