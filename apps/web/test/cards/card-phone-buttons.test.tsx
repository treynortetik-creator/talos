import {
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type CardT,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { armCard, resetArmForTests } from '../../src/features/cards/arm.tsx'
import { CardDeepLink } from '../../src/features/cards/CardDeepLink.tsx'
import { resetPushApproveForTests } from '../../src/features/cards/pushApprove.ts'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { AnswerButton } from '../../src/ui/AnswerButton.tsx'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'
import { phoneWidth, restoreWidth } from './phoneWidth.ts'

// The phone layout of a card that can be approved (rules 1-7): what the buttons are, say and are called. A computer is unchanged.
describe('card phone', () => {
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
  const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

  describe('a card on a phone', () => {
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
  })
})

// The phone layout's rules that could let a wrong tap through or hide what is agreed to: arming, the words above and under
// the buttons, what may be a title or shown as a command, the delete line, and changes while a card is open.
describe('card phone rules', () => {
  const realNow = armClock.now
  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
    phoneWidth(true)
  })
  afterEach(() => {
    restoreIO()
    restoreWidth()
    armClock.now = realNow
    delete (globalThis as Record<string, unknown>).Capacitor
    resetArmForTests()
    resetPushApproveForTests()
  })

  const FEATURES = [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_2_FEATURE, ALWAYS_ALLOW_TOOLS_FEATURE]
  const show = (card: CardT, threadName = 'General') => {
    const client = setup({ cards: [card] })
    client.store.setState((s) => ({ ...s, presence: { ...s.presence, features: FEATURES } }))
    renderWith(<LiveCard id={card.id} threadName={threadName} />, client)
    return client
  }
  const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')
  const purchase = (over: Record<string, unknown> = {}) =>
    makeCard({
      kind: 'purchase',
      title: 'Pay for 4 nights at Casa do Largo',
      primary_label: 'Pay €612.00',
      fields: [{ key: 'total', label: 'Total', value: '612', editable: true, multiline: false }],
      ...over,
    })

  describe('a card that changes while it is open', () => {
    /** A width the test can change under a mounted card. */
    function switchableWidth() {
      let phone = true
      const listeners = new Set<() => void>()
      window.matchMedia = ((q: string) => ({
        get matches() {
          return phone && q === PHONE_QUERY
        },
        addEventListener: (_: string, f: () => void) => listeners.add(f),
        removeEventListener: (_: string, f: () => void) => listeners.delete(f),
      })) as unknown as typeof window.matchMedia
      return (next: boolean) =>
        act(() => {
          phone = next
          for (const f of listeners) f()
        })
    }

    it('keeps an edit across a computer width and back', async () => {
      const width = switchableWidth()
      const user = userEvent.setup()
      const client = show(purchase())
      await user.click(screen.getByRole('button', { name: 'Edit' }))
      await user.type(screen.getByDisplayValue('612'), '0')
      width(false)
      expect(screen.getByDisplayValue('6120')).toBeTruthy()
      expect(document.querySelector('[data-card-row]')).toBeNull()
      width(true)
      await user.click(armed(screen.getByRole('button', { name: /^Allow edited/ })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect(JSON.stringify(resolves(client)[0])).toContain('"6120"')
    })
  })

  describe('a notification Approve that only arms the card', () => {
    it('asks for "Allow", the word on the phone\u2019s button', async () => {
      const card = makeCard({
        kind: 'generic',
        risk: 'high',
        title: 'Old drafts',
        primary_label: 'Delete',
        destination: [],
        fields: [],
      })
      const client = setup({ cards: [card] })
      // the shell cannot be asked, so nothing is sent
      ;(globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          TalosPush: {
            claimApprove: async () => Promise.reject(new Error('no shell')),
            addListener: () => ({ remove() {} }),
          },
        },
      }
      armCard(card.id, Date.now(), `${'A'.repeat(42)}Q`)
      renderWith(<CardDeepLink />, client, `/card/${card.id}`, '/card/:id')
      const alert = await screen.findByRole('alert', {}, { timeout: t(3000) })
      expect(alert.textContent).toContain('Allow')
      expect(alert.textContent).not.toContain('Delete')
      expect(resolves(client)).toHaveLength(0)
    })
  })
})

// Enter and Space on an answer button count only while the owner can read it; else the card comes into view (src/lib/inSight.ts).
// jsdom has no layout: the thread's box, the card and its button are given their places by hand. Each kind of answer button is in card-arm,
// secret-card, card-phone-rules and question-files.
describe('card key in sight', () => {
  const VIEW = { top: 100, height: 500 }
  let t = 1000
  /** Where the card starts in the thread, and how tall it is; its button is 44 px, 60 px above the card's end. */
  let card = { top: 1200, height: 300 }
  let scrollTop = 0
  const answered = vi.fn()

  const rect = (top: number, height: number) =>
    ({ top, bottom: top + height, height, left: 0, right: 300, width: 300 }) as DOMRect
  const buttonTop = () => VIEW.top + card.top + card.height - 60 - scrollTop

  function show(extra?: React.ReactNode) {
    render(
      <div data-testid="thread" style={{ overflowY: 'auto' }}>
        <form
          data-card-id="c_1"
          onSubmit={(e) => {
            e.preventDefault()
            answered()
          }}
        >
          {extra}
          <AnswerButton type="submit">Allow</AnswerButton>
        </form>
      </div>,
    )
    const thread = screen.getByTestId('thread')
    const button = screen.getByRole('button', { name: 'Allow' })
    thread.getBoundingClientRect = () => rect(VIEW.top, VIEW.height)
    Object.defineProperties(thread, {
      clientHeight: { value: VIEW.height },
      scrollHeight: { value: 3000 },
      scrollTop: {
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = Math.max(0, Math.min(v, 3000 - VIEW.height))
        },
      },
    })
    const form = thread.querySelector('form') as HTMLElement
    form.getBoundingClientRect = () => rect(VIEW.top + card.top - scrollTop, card.height)
    button.getBoundingClientRect = () => rect(buttonTop(), 44)
    // the place it has now is the one it has had all along
    window.dispatchEvent(new Event('resize'))
    t += ARM_MS
    return button
  }
  const inView = () => buttonTop() >= VIEW.top && buttonTop() + 44 <= VIEW.top + VIEW.height

  beforeEach(() => {
    t = 1000
    scrollTop = 0
    card = { top: 1200, height: 300 }
    answered.mockClear()
    vi.spyOn(armClock, 'now').mockImplementation(() => t)
    vi.spyOn(armClock, 'lag').mockImplementation(() => 0)
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    Reflect.deleteProperty(document, 'elementFromPoint')
  })

  it.each(['{Enter}', ' '])('out of sight, %s answers nothing and brings the whole card into view', async (key) => {
    const button = show()
    button.focus()
    await userEvent.keyboard(key)
    expect(answered).not.toHaveBeenCalled()
    expect(VIEW.top + card.top - scrollTop).toBeGreaterThanOrEqual(VIEW.top)
    expect(inView()).toBe(true)
    await userEvent.keyboard(key) // at once: the card has only just come into view
    expect(answered).not.toHaveBeenCalled()
    t += ARM_MS
    await userEvent.keyboard(key)
    expect(answered).toHaveBeenCalledTimes(1)
  })

  it('under the message box, or anything else that lies over it, it is not in sight', async () => {
    scrollTop = 1000
    const over = document.body.appendChild(document.createElement('div'))
    const button = show()
    Object.assign(document, { elementFromPoint: (_x: number, y: number) => (y > 500 ? over : button) })
    button.focus()
    await userEvent.keyboard('{Enter}')
    expect(answered).not.toHaveBeenCalled()
    expect(buttonTop() + 44).toBeLessThanOrEqual(500)
    over.remove()
  })
})
