// #2336: a button that answers does nothing for 600 ms after it appears on screen, or after it moves there without the owner
// scrolling. jsdom has no layout, so a button's place is stubbed by hand and the move is told to the module the way the
// browser would (a resize). A real-browser run is still needed for what the engine paints.
import {
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type CardT,
  composeDialogCard,
  composePermissionCard,
  composeSignInCard,
  type MessageT,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { t as scaled } from '@talos-app/testkit'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setCovered } from '../../src/features/look/idle/cover.ts'
import { ChoiceButtons } from '../../src/features/threads/ChoiceButtons.tsx'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { keysTaken, ONLY_IN_SIGHT } from '../helpers/arm.ts'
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

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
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
const iso = (ms: number) => new Date(ms).toISOString()
const dialog = (over: Partial<WorkerDialogT>): CardT =>
  composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
    dialog: {
      id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
      kind: 'trust',
      subject: '/home/alex/proj',
      options: ['Yes, I trust this folder', 'No, exit'],
      cursor: 0,
      seen_at: iso(NOW),
      expires_at: iso(NOW + 900_000),
      ...over,
    } as WorkerDialogT,
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT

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
const withAlways = (card: CardT) => {
  const client = setup({ cards: [card] })
  client.store.setState((s) => ({
    ...s,
    presence: { ...s.presence, features: [...(s.presence.features ?? []), ALWAYS_ALLOW_TOOLS_FEATURE] },
  }))
  return client
}

/** Draw a card; give back the client and the one press that answers with this control. */
type Case = () => { client: FakeClient; control: () => Element }
const plain = (card: CardT, name: string | RegExp, client = setup({ cards: [card] })): ReturnType<Case> => {
  show(card, client)
  return { client, control: () => button(name) }
}

const controls: [string, Case][] = [
  ['Send on an action card', () => plain(makeCard(), 'Send')],
  ['Discard on an action card', () => plain(makeCard(), 'Kill draft')],
  [
    'Send note (revise)',
    () => {
      const card = makeCard()
      const client = show(card)
      fireEvent.click(button(`More actions for ${card.title}`))
      fireEvent.click(screen.getByRole('menuitem', { name: /what to change/ }))
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'shorter' } })
      return { client, control: () => button('Send note') }
    },
  ],
  ['Allow', () => plain(permission(), /^Allow:/)],
  ['Deny', () => plain(permission(), 'Deny')],
  [
    'Allow until the agent restarts',
    () => {
      const r = plain(permission(), /until your agent restarts/)
      fireEvent.click(button('Details'))
      return r
    },
  ],
  [
    'Always allow',
    () => {
      const card = permission()
      return plain(card, 'Always Allow', withAlways(card))
    },
  ],
  [
    'Send deny (note)',
    () => {
      const r = plain(permission(), 'Send deny')
      fireEvent.click(button('Details'))
      fireEvent.click(button('Deny and tell your agent why'))
      return r
    },
  ],
  [
    'Allow with Details open',
    () => {
      const r = plain(permission(), /^Allow:/)
      fireEvent.click(screen.getByTestId('permission-open'))
      return r
    },
  ],
  ['a dialog option', () => plain(dialog({}), 'Yes, I trust this folder')],
  [
    'a dialog free-text Send',
    () => {
      const card = dialog({ kind: 'agent_question', subject: null, options: ['Red', 'Other…'], free_text: 1 } as never)
      const client = show(card)
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'green' } })
      return { client, control: () => button('Send your answer') }
    },
  ],
  [
    'Send your answers (several questions)',
    () => {
      const card = dialog({
        kind: 'agent_question',
        subject: null,
        options: [],
        cursor: null,
        questions: [
          { header: 'Color', question: 'Which?', options: ['Red', 'Blue'] },
          { header: 'Size', question: 'How big?', options: ['Small', 'Large'] },
        ],
      } as never)
      const client = show(card)
      fireEvent.click(screen.getByRole('radio', { name: 'Red' }))
      fireEvent.click(screen.getByRole('radio', { name: 'Small' }))
      return { client, control: () => button('Send your answers') }
    },
  ],
  [
    'the sign-in Send',
    () => {
      const card = composeSignInCard({
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40B',
        prompt: {
          id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
          url: 'https://claude.ai/oauth/authorize?code=true&client_id=x',
          thread: 'general',
          retry: false,
          expires_at: iso(NOW + 900_000),
        },
        thread_id: 'general',
        thread_name: 'General',
        now: NOW,
      }) as CardT
      const client = show(card)
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'abcDEF123_-#xyz' } })
      return { client, control: () => button('Send') }
    },
  ],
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

describe('a choice under a message', () => {
  it('does nothing at 0 and 599 ms, and sends once at 600', async () => {
    const client = setup({}) as FakeClient
    const send = vi.spyOn(client, 'sendMessage')
    render(
      <ClientProvider client={client}>
        <ChoiceButtons
          m={{ id: 'm_1', thread_id: 'general', text: 'Go on?', choices: ['Yes'] } as unknown as MessageT}
        />
      </ClientProvider>,
    )
    tap(button('Yes'))
    t += ARM_MS - 1
    tap(button('Yes'))
    expect(send).not.toHaveBeenCalled()
    t += 1
    tap(button('Yes'))
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('takes Enter and Space only in sight', () => {
    render(
      <ClientProvider client={setup({})}>
        <ChoiceButtons
          m={{ id: 'm_1', thread_id: 'general', text: 'Go on?', choices: ['Yes'] } as unknown as MessageT}
        />
      </ClientProvider>,
    )
    expect(keysTaken(button('Yes'))).toEqual(ONLY_IN_SIGHT)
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

  it('by keyboard is held back until the wait is over, keeps focus, and looks the same before and after', async () => {
    const client = show(makeCard())
    const send = button('Send')
    send.focus()
    const look = () => [send.className, send.getAttribute('style'), send.hasAttribute('disabled')]
    const before = look()
    expect(fireEvent.keyDown(send, { key: 'Enter' })).toBe(false) // the browser's click is cancelled
    expect(fireEvent.keyDown(send, { key: ' ' })).toBe(false)
    fireEvent.click(send, { detail: 0 })
    await settle()
    expect(answers(client)).toEqual([])
    expect(document.activeElement).toBe(send)
    t += ARM_MS
    expect(look()).toEqual(before)
    expect(fireEvent.keyDown(send, { key: 'Enter' })).toBe(true)
    fireEvent.click(send, { detail: 0 })
    await settle()
    expect(answers(client)).toHaveLength(1)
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

  it('counts several small moves together', async () => {
    const { client, at } = ready()
    for (const top of [306, 312]) {
      at.top = top
      resize()
    }
    expect(await sentAfterTap(client)).toBe(0)
  })

  it('stays ready through the owner scrolling', async () => {
    const { client, at } = ready()
    const scroller = button('Send').closest('article')?.parentElement as HTMLElement
    let top = 0
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => top,
      set: (v: number) => {
        top = v
      },
    })
    for (const y of [120, 400]) {
      top = y
      at.top = 300 - y
      fireEvent.scroll(scroller)
    }
    expect(await sentAfterTap(client)).toBe(1)
  })
})

describe('after one card is answered', () => {
  it('a tap made too soon sends nothing and says so, until the next tap', async () => {
    const client = show(makeCard())
    tap(button('Send'))
    expect(screen.getByTestId('press-too-soon').textContent).toMatch(/nothing was sent/)
    t += ARM_MS
    expect(answers(client)).toEqual([])
    tap(button('Send'))
    await settle()
    expect(screen.queryByTestId('press-too-soon')).toBeNull()
    expect(answers(client)).toHaveLength(1)
  })

  it('a card that did not move takes the next tap', async () => {
    const a = makeCard()
    const b = makeCard({ title: 'Second', primary_label: 'Post' })
    const client = spied(setup({ cards: [a, b] }))
    renderWith(
      <>
        <LiveCard id={b.id} />
        <LiveCard id={a.id} />
      </>,
      client,
    )
    place(button('Post'), 100)
    resize()
    t += ARM_MS
    tap(button('Send'))
    await settle()
    tap(button('Post'))
    await settle()
    expect(answers(client).map(([id]) => id)).toEqual([a.id, b.id])
  })
})

describe('the few pixels a card slides as it appears', () => {
  it('a real move after that waits again, also one made of small steps', async () => {
    const client = show(makeCard())
    const at = place(button('Send'), 300)
    resize()
    t += 5000
    for (const top of [306, 312]) {
      at.top = top
      resize()
      t += 200
    }
    tap(button('Send'))
    await settle()
    expect(answers(client)).toEqual([])
    t += ARM_MS
    tap(button('Send'))
    await settle()
    expect(answers(client)).toHaveLength(1)
  })
})

describe('a card that something else covered (a sheet, a menu, a banner)', () => {
  const NAME = 'Send'
  const covered = async () => {
    const card = makeCard({ primary_label: NAME })
    const client = show(card)
    const el = button(NAME)
    place(el, 300)
    const cover = document.body.appendChild(document.createElement('div'))
    let over = false
    document.elementFromPoint = () => (over ? cover : el)
    resize()
    t += ARM_MS
    return {
      client,
      el,
      set: (on: boolean) => {
        over = on
      },
      done: () => {
        cover.remove()
        // jsdom has no elementFromPoint: the stub must not stay for other tests
        delete (document as Partial<Document>).elementFromPoint
      },
    }
  }

  it('waits again when the cover goes away, although it never moved', async () => {
    const c = await covered()
    try {
      c.set(true)
      resize()
      t += 5000
      c.set(false)
      tap(c.el)
      await settle()
      expect(answers(c.client)).toHaveLength(0)
      t += ARM_MS
      tap(c.el)
      await settle()
      expect(answers(c.client)).toHaveLength(1)
    } finally {
      c.done()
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
  it('Allow that turns into Allow anyway waits again', async () => {
    const card = { ...permission(), session_allow: undefined } as unknown as CardT
    const client = show(card)
    t += 5000
    fireEvent.click(screen.getByTestId('permission-open'))
    t += 5000
    const allow = button(/^Allow:/)
    act(() =>
      client.store.setState((s) => ({
        ...s,
        cards: s.cards.map(
          (c) =>
            ({
              ...c,
              explain: { status: 'ready', sentence: 'Deletes the disk.', action: 'x', risk: 'high', mismatch: true },
            }) as never,
        ),
      })),
    )
    expect(allow.textContent).toBe('Allow anyway')
    tap(allow)
    await settle()
    expect(answers(client)).toEqual([])
  })
  it('Safari panning the page for the keyboard is a move', async () => {
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, height: 800, width: 400, scale: 1 })
    vi.stubGlobal('visualViewport', vv)
    const client = show(makeCard())
    place(button('Send'), 300)
    resize()
    t += 5000
    vv.height = 500
    act(() => void vv.dispatchEvent(new Event('resize')))
    vv.offsetTop = 200
    act(() => void vv.dispatchEvent(new Event('scroll')))
    tap(button('Send'))
    await settle()
    vi.unstubAllGlobals()
    expect(answers(client)).toEqual([])
  })
  it.each([0, 1, 50])(
    'iOS shrinking the view for the keyboard, then scrolling the thread by itself %i ms later, is a move',
    async (gap) => {
      const vv = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, height: 800, width: 400, scale: 1 })
      vi.stubGlobal('visualViewport', vv)
      const client = show(makeCard())
      const at = place(button('Send'), 600)
      const scroller = button('Send').closest('article')?.parentElement as HTMLElement
      let top = 0
      Object.defineProperty(scroller, 'scrollTop', {
        get: () => top,
        set: (v: number) => {
          top = v
        },
      })
      resize()
      t += 5000
      vv.height = 500
      act(() => void vv.dispatchEvent(new Event('resize'))) // the card has not moved yet
      t += gap
      top = 300
      at.top = 300
      fireEvent.scroll(scroller)
      t += 120
      tap(button('Send'))
      await settle()
      const early = answers(client).length
      t += 600
      tap(button('Send'))
      await settle()
      vi.unstubAllGlobals()
      expect([early, answers(client).length]).toEqual([0, 1])
    },
  )
  it('the keyboard closes, the owner scrolls to the card and taps it: the first tap counts', async () => {
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, height: 500, width: 400, scale: 1 })
    vi.stubGlobal('visualViewport', vv)
    const client = show(makeCard())
    const at = place(button('Send'), 600)
    const scroller = button('Send').closest('article')?.parentElement as HTMLElement
    let top = 0
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => top,
      set: (v: number) => {
        top = v
      },
    })
    resize()
    t += 5000
    const closed = t
    vv.height = 800
    act(() => void vv.dispatchEvent(new Event('resize')))
    for (const ms of [300, 400, 500, 600, 700]) {
      t = closed + ms
      top += 60
      at.top -= 60
      fireEvent.scroll(scroller)
    }
    t = closed + 1000
    tap(button('Send'))
    await settle()
    vi.unstubAllGlobals()
    expect(answers(client)).toHaveLength(1)
  })
  it.each([0, 25])(
    'the other order seen on the simulator: a small scroll, the view changing %i ms later, then a bigger scroll, is a move',
    async (gap) => {
      const vv = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, height: 800, width: 400, scale: 1 })
      vi.stubGlobal('visualViewport', vv)
      const client = show(makeCard())
      const at = place(button('Send'), 600)
      const scroller = button('Send').closest('article')?.parentElement as HTMLElement
      let top = 0
      Object.defineProperty(scroller, 'scrollTop', {
        get: () => top,
        set: (v: number) => {
          top = v
        },
      })
      resize()
      t += 5000
      top = 26
      at.top = 574
      fireEvent.scroll(scroller)
      t += gap
      vv.height = 500
      act(() => void vv.dispatchEvent(new Event('resize')))
      t += 1
      top = 300
      at.top = 300
      fireEvent.scroll(scroller)
      t += 120
      tap(button('Send'))
      await settle()
      const early = answers(client).length
      t += 600
      tap(button('Send'))
      await settle()
      vi.unstubAllGlobals()
      expect([early, answers(client).length]).toEqual([0, 1])
    },
  )
  const still = () => {
    const client = show(makeCard({ primary_label: 'Send' }))
    const at = place(button('Send'), 300)
    resize()
    t += 5000
    return { client, at }
  }
  const swept = () => act(async () => void (await new Promise((r) => setTimeout(r, scaled(60)))))

  it('coming back to the app', async () => {
    const { client } = still()
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    tap(button('Send'))
    await settle()
    expect(answers(client)).toEqual([])
    t += ARM_MS
    tap(button('Send'))
    await settle()
    expect(answers(client)).toHaveLength(1)
  })

  it('a page change that moved it and moved it back, with nothing else to tell of it', async () => {
    const { client, at } = still()
    at.top = 500
    document.body.setAttribute('data-moved', '1')
    await swept()
    document.body.removeAttribute('data-moved')
    at.top = 300
    tap(button('Send'))
    await settle()
    expect(answers(client)).toEqual([])
  })

  it('hidden and drawn again in the same place', async () => {
    const { client } = still()
    const el = button('Send')
    const drawn = el.getBoundingClientRect
    el.getBoundingClientRect = () => ({ top: 300, bottom: 300, left: 10, right: 10, width: 0, height: 0 }) as DOMRect
    resize()
    el.getBoundingClientRect = drawn
    tap(el)
    await settle()
    expect(answers(client)).toEqual([])
  })

  it('a move sideways', async () => {
    const { client } = still()
    const el = button('Send')
    el.getBoundingClientRect = () =>
      ({ top: 300, bottom: 344, left: 60, right: 160, width: 100, height: 44 }) as DOMRect
    tap(el)
    await settle()
    expect(answers(client)).toEqual([])
  })
})

describe('covers a hit test cannot judge', () => {
  afterEach(() => {
    delete (document as Partial<Document>).elementFromPoint
  })
  it('a button that has just become enabled answers at once: disabled is not covered', async () => {
    const card = dialog({
      kind: 'agent_question',
      subject: null,
      options: [],
      cursor: null,
      questions: [
        { header: 'Color', question: 'Which?', options: ['Red', 'Blue'] },
        { header: 'Size', question: 'How big?', options: ['Small', 'Large'] },
      ],
    } as never)
    const client = show(card)
    const send = button('Send your answers') as HTMLButtonElement
    place(send, 300)
    // Button has disabled:pointer-events-none, so a browser's hit test falls through to the form
    document.elementFromPoint = () => (send.disabled ? send.parentElement : send)
    resize()
    t += 60_000
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }))
    resize()
    t += 2000
    fireEvent.click(screen.getByRole('radio', { name: 'Small' }))
    resize()
    t += 300
    tap(send)
    await settle()
    expect(answers(client)).toHaveLength(1)
  })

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

  it('a sheet that closes over a button while it is disabled still starts the wait', async () => {
    const card = dialog({
      kind: 'agent_question',
      subject: null,
      options: [],
      cursor: null,
      questions: [
        { header: 'Color', question: 'Which?', options: ['Red', 'Blue'] },
        { header: 'Size', question: 'How big?', options: ['Small', 'Large'] },
      ],
    } as never)
    const client = show(card)
    const send = button('Send your answers') as HTMLButtonElement
    place(send, 300)
    const cover = document.body.appendChild(document.createElement('div'))
    let over = true
    document.elementFromPoint = () => (over ? cover : send.disabled ? send.parentElement : send)
    resize()
    t += 5000
    over = false
    resize()
    t += 100
    fireEvent.click(screen.getByRole('radio', { name: 'Red' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Small' }))
    resize()
    t += 100
    tap(send)
    cover.remove()
    await settle()
    expect(answers(client)).toEqual([])
  })
})

describe('a page too busy to handle a tap when it is made', () => {
  it('the wait is measured to the tap, not to when the page got round to it', async () => {
    const client = show(makeCard({ primary_label: 'Send' }))
    const at = place(button('Send'), 300)
    resize()
    t += 5000
    at.top = 500
    resize()
    t += ARM_MS + 100
    lag = 500 // tapped 200 ms after the move
    tap(button('Send'))
    await settle()
    expect(answers(client)).toEqual([])
    lag = 50
    tap(button('Send'))
    await settle()
    expect(answers(client)).toHaveLength(1)
  })

  it('lag: from the time of the event, and none when the two clocks have drifted apart', () => {
    vi.mocked(armClock.lag).mockRestore()
    vi.spyOn(performance, 'now').mockReturnValue(100_000)
    expect(armClock.lag({ timeStamp: 99_400 })).toBe(600)
    expect(armClock.lag({ timeStamp: 100_010 })).toBe(0)
    expect(armClock.lag({ timeStamp: 90_000 })).toBe(0)
  })
})

// A move is dated when the page looks, so one it was told nothing about must not wait for the press to be noticed.
describe('a move that nothing announced', () => {
  const later = (ms: number) => {
    for (let passed = 0; passed < ms; passed += 50) {
      t += 50
      act(() => void vi.advanceTimersByTime(50))
    }
  }
  afterEach(() => {
    vi.useRealTimers()
    document.documentElement.removeAttribute('data-moved')
  })

  it.each([
    ['on the root element, which is not watched', () => document.documentElement.setAttribute('data-moved', '1')],
    [
      'while the page drew no frames',
      () => {
        vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
        document.body.append(document.createElement('i'))
      },
    ],
  ])('%s: a tap a second later is taken, one right after it is not', async (_name, unannounced) => {
    vi.useFakeTimers()
    const client = show(permission())
    const allow = button(/^Allow:/)
    const at = place(allow, 100)
    resize()
    later(2000)

    await act(async () => unannounced())
    at.top = 300
    later(500)
    tap(allow)
    expect(answers(client)).toHaveLength(0)

    later(2000)
    at.top = 500
    later(1000)
    tap(allow)
    expect(answers(client)).toHaveLength(1)
  })
})
