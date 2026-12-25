import {
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  CARD_KINDS,
  type CardT,
  cardNotice,
  composeDialogCard,
  composePermissionCard,
  composeSignInCard,
  noticeSubtitle,
  shownHash,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armCard, resetArmForTests } from '../../src/features/cards/arm.tsx'
import { CardDeepLink } from '../../src/features/cards/CardDeepLink.tsx'
import { resetPushApproveForTests } from '../../src/features/cards/pushApprove.ts'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { endDropTaps } from '../../src/lib/ghostTap.ts'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'
import { phoneWidth, restoreWidth } from './phoneWidth.ts'

// What a tap on a card sends must not depend on how the card is drawn: the phone and the computer send the same answer, for every
// kind of card and every way to answer. What each answer holds is checked in cardview, permission-card and permission-rules.
describe('card phone payloads', () => {
  const AT = Date.parse('2026-10-28T15:59:00.000Z')
  const LATER = '2026-10-29T15:59:00.000Z'
  const ID = 'c_01JBF3V7Q8K2M4N6P8R0S2T4F2'

  const realMatchMedia = window.matchMedia
  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => {
    restoreIO()
    window.matchMedia = realMatchMedia
  })
  const width = (phone: boolean) => {
    window.matchMedia = ((q: string) => ({
      matches: phone && q === PHONE_QUERY,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia
  }

  const permission = (): CardT => {
    const rules = [{ tool: 'Bash', content: 'git status' }]
    const c = composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'See what changed',
        input_preview: '{"command": "git status"}',
      },
      card_id: ID,
      thread_id: 'general',
      now: AT,
      client_version: '2.1.312',
      deny_note: true,
      session_allow: { rules },
    })
    // Talos and the explanation both know this one, so its button says Allow
    return {
      ...c,
      session_allow: { rules, always_scope: 'main' },
      seen: { finds: [] },
      explain: { status: 'ready', tag: 'Reads files', sentence: 'Shows what changed.', mismatch: false },
    } as CardT
  }
  const dialog = (): CardT =>
    composeDialogCard({
      card_id: ID,
      dialog: {
        id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
        kind: 'trust',
        subject: '~/Documents/x',
        options: ['No, exit', 'Yes, I trust this folder'],
        cursor: 1,
        seen_at: new Date(AT).toISOString(),
        expires_at: LATER,
      },
      thread_id: 'general',
      thread_name: 'General',
      now: AT,
    }) as CardT
  const signIn = (): CardT =>
    composeSignInCard({
      card_id: ID,
      prompt: {
        id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
        url: 'https://claude.ai/oauth/authorize?code=true&state=abc123',
        thread: 'general',
        retry: false,
        expires_at: LATER,
      },
      thread_id: 'general',
      thread_name: 'General',
      now: AT,
    }) as CardT

  type Press = (card: CardT, user: ReturnType<typeof userEvent.setup>) => Promise<void>
  const el = (selector: string) => {
    const found = document.querySelector<HTMLElement>(selector)
    if (!found) throw new Error(`no ${selector}`)
    return found
  }
  const button = (name: string | RegExp) => screen.getByRole('button', { name })
  const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  /** Some buttons of a permission card are behind Details, at every width. */
  const more: Press = async (_c, user) => {
    const b = screen.queryByRole('button', { name: 'Details' })
    if (b) await user.click(b)
  }
  const primary: Press = async (_c, user) => user.click(armed(el('[data-card-primary]')))
  const always: Press = async (_c, user) => user.click(armed(el('[data-card-always]')))
  const deny: Press = async (c, user) =>
    user.click(armed(button(new RegExp(`^(Deny(: .*)?|${escaped(c.kill_label)})$`))))
  const edited: Press = async (c, user) => {
    await user.click(button('Edit'))
    await user.type(screen.getByDisplayValue('Re: Saturday booking'), ' at noon')
    await primary(c, user)
  }
  const revise: Press = async (_c, user) => {
    await user.click(button(/^More actions/))
    await user.click(screen.getByRole('menuitem', { name: /what to change/ }))
    await user.type(screen.getByRole('textbox', { name: /should .* change/ }), 'shorter')
    await user.click(armed(button('Send note')))
  }
  const session: Press = async (c, user) => {
    await more(c, user)
    await user.click(armed(el('[data-card-session]')))
  }
  const denyNote: Press = async (c, user) => {
    await more(c, user)
    await user.click(button('Deny and tell your agent why'))
    await user.type(screen.getByRole('textbox', { name: 'Note for Claude' }), 'use the other one')
    await user.click(armed(button('Send deny')))
  }
  const sheet =
    (name: string): Press =>
    async (c, user) => {
      await more(c, user)
      const b = screen.getAllByRole('button').find((x) => x.textContent === name)
      await user.click(armed(b as HTMLElement))
    }

  type Case = [string, () => CardT, Press]
  const cases: Case[] = [
    // `secret` has one card of its own on both, with a field instead of these buttons: secret-card.test.tsx
    ...CARD_KINDS.filter((k) => k !== 'permission' && k !== 'dialog' && k !== 'secret').flatMap((kind): Case[] => {
      const make = () => makeCard({ id: ID, kind })
      const both: Case[] = [
        [`${kind} allow`, make, primary],
        [`${kind} deny`, make, deny],
      ]
      // the other answers go through the same buttons for every kind
      if (kind === 'email')
        both.push([`${kind} edited`, make, edited], [`${kind} revise`, make, revise], [`${kind} always`, make, always])
      return both
    }),
    ['permission allow', permission, primary],
    ['permission deny', permission, deny],
    ['permission session', permission, session],
    ['permission always', permission, async (c, u) => always(c, u)],
    ['permission deny with a note', permission, denyNote],
    ['permission sheet allow', permission, sheet('Allow')],
    ['permission sheet deny', permission, sheet('Deny')],
    ['dialog choice', dialog, async (_c, u) => u.click(armed(button(/Yes, I trust this folder/)))],
    [
      'sign-in send',
      signIn,
      async (_c, u) => {
        await u.type(screen.getByRole('textbox', { name: 'Sign-in code' }), 'abc#123')
        await u.click(armed(button('Send')))
      },
    ],
  ]

  async function sent([, make, press]: Case): Promise<string> {
    const card = make()
    const client = setup({ cards: [card] })
    client.store.setState((s) => ({
      ...s,
      presence: {
        ...s.presence,
        features: [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_2_FEATURE, ALWAYS_ALLOW_TOOLS_FEATURE],
      },
    }))
    renderWith(<LiveCard id={card.id} />, client)
    const frames = () => client.sent.filter((f) => f.type === 'card.resolve')
    await press(card, userEvent.setup())
    await waitFor(() => expect(frames().length).toBe(1))
    // the envelope's id and time, and the fresh device key of each client (and so its signature), differ on every run
    const out = JSON.stringify(
      frames().map((f) => {
        const { id, ts, device_id, osig, ...rest } = f as Record<string, unknown>
        expect(osig).toBeTruthy()
        return rest
      }),
    )
    cleanup()
    endDropTaps() // a closed Details drops the taps of the next moment; the next round starts without that
    return out
  }

  describe('what a card tap sends', () => {
    it.each(cases)('%s: the same on a phone and a computer', async (...c) => {
      width(false)
      const computer = await sent(c)
      width(true)
      const phone = await sent(c)
      expect(phone).toBe(computer)
      if (/ (allow|deny)$/.test(c[0]))
        expect(computer).toContain(`"action":"${c[0].endsWith('deny') ? 'kill' : 'primary'}"`)
    })
  })
})

// The rarer answers: several questions, notes, session rules, an edited amount, and Approve on a notification.
describe('card phone payloads more', () => {
  const AT = Date.parse('2026-10-28T15:59:00.000Z')
  const LATER = '2026-10-29T15:59:00.000Z'
  const ID = 'c_01JBF3V7Q8K2M4N6P8R0S2T4F2'
  const TOKEN = `${'A'.repeat(42)}Q`

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
    resetArmForTests()
    resetPushApproveForTests()
  })
  afterEach(() => {
    restoreIO()
    restoreWidth()
    delete (globalThis as Record<string, unknown>).Capacitor
    resetArmForTests()
    resetPushApproveForTests()
  })

  const permission = (scope = 'main'): CardT => {
    const rules = [{ tool: 'Bash', content: 'git status' }]
    const c = composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'See what changed',
        input_preview: '{"command": "git status"}',
      },
      card_id: ID,
      thread_id: 'general',
      now: AT,
      client_version: '2.1.312',
      deny_note: true,
      session_allow: { rules },
    })
    // Talos and the explanation both know this one, so its button says Allow
    return {
      ...c,
      session_allow: { rules, always_scope: scope },
      seen: { finds: [] },
      explain: { status: 'ready', tag: 'Reads files', sentence: 'Shows what changed.', mismatch: false },
    } as CardT
  }
  const ask = (dialog: Partial<WorkerDialogT>): CardT =>
    composeDialogCard({
      card_id: ID,
      dialog: {
        id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
        kind: 'agent_question',
        subject: null,
        options: [],
        cursor: null,
        seen_at: new Date(AT).toISOString(),
        expires_at: LATER,
        ...dialog,
      } as WorkerDialogT,
      thread_id: 'general',
      thread_name: 'General',
      now: AT,
    }) as CardT
  const tabs = () =>
    ask({
      questions: [
        { header: 'Color', question: 'Which color?', options: ['Red', 'Blue'] },
        { header: 'Size', question: 'Which size?', options: ['Small', 'Other\u2026'], free_text: 1 },
      ],
    })
  const freeText = () => ask({ subject: 'Which color?', options: ['Red', 'Other\u2026'], free_text: 1 })

  type Press = (user: ReturnType<typeof userEvent.setup>) => Promise<void>
  const el = (selector: string) => {
    const found = document.querySelector<HTMLElement>(selector)
    if (!found) throw new Error(`no ${selector}`)
    return found
  }
  const button = (name: string | RegExp) => screen.getByRole('button', { name })
  /** The session rule and Deny with a note are behind Details, at every width. */
  const more: Press = async (user) => {
    const b = screen.queryByRole('button', { name: 'Details' })
    if (b) await user.click(b)
  }
  const withDetails =
    (selector: string): Press =>
    async (user) => {
      await more(user)
      await user.click(armed(el(selector)))
    }
  const emptyNote =
    (words: string): Press =>
    async (user) => {
      await more(user)
      await user.click(button('Deny and tell your agent why'))
      if (words) await user.type(screen.getByRole('textbox', { name: 'Note for Claude' }), words)
      await user.click(armed(button('Send deny')))
    }
  const editThenAllow =
    (current: string): Press =>
    async (user) => {
      await user.click(button('Edit'))
      await user.type(screen.getByDisplayValue(current), ' at noon')
      await user.click(armed(el('[data-card-primary]')))
    }
  const twoFields = () =>
    makeCard({
      id: ID,
      kind: 'purchase',
      fields: [
        { key: 'subject', label: 'Subj', value: 'Re: Saturday booking', editable: true, multiline: false },
        { key: 'total', label: 'Total', value: '612', editable: true, multiline: false },
      ],
    })

  const cases: [string, () => CardT, Press][] = [
    [
      'several questions',
      tabs,
      async (user) => {
        const group = (header: string) => within(screen.getByRole('group', { name: new RegExp(`^${header}`) }))
        await user.click(armed(group('Color').getByRole('radio', { name: 'Blue' })))
        await user.click(armed(group('Size').getByRole('radio', { name: 'Other\u2026' })))
        await user.type(group('Size').getByRole('textbox'), 'extra large')
        await user.click(armed(button('Send your answers')))
      },
    ],
    [
      'free text',
      freeText,
      async (user) => {
        const form = screen.getByTestId('dialog-free-text')
        await user.type(within(form).getByRole('textbox'), 'green')
        await user.click(armed(within(form).getByRole('button')))
      },
    ],
    ['session rule from Details', () => permission(), withDetails('[data-card-session]')],
    ['Always Allow from Details', () => permission(), withDetails('[data-card-always]')],
    ['deny with no note', () => permission(), emptyNote('')],
    ['deny with a note of spaces', () => permission(), emptyNote('   ')],
    [
      'Always Allow in a thread scope',
      () => permission('general'),
      async (user) => user.click(armed(el('[data-card-always]'))),
    ],
    ['allow with an edited total', twoFields, editThenAllow('612')],
    ['allow with an edited body', () => makeCard({ id: ID }), editThenAllow('Hi, thanks for holding the room.')],
  ]

  /** The frames a tap sent, without what differs on every run: the envelope's id and time, the device key and its signature. */
  async function frames(client: ReturnType<typeof setup>): Promise<string> {
    const all = () => client.sent.filter((f) => f.type === 'card.resolve')
    await waitFor(() => expect(all().length).toBe(1))
    return JSON.stringify(
      all().map((f) => {
        const { id, ts, device_id, osig, ...rest } = f as Record<string, unknown>
        expect(osig).toBeTruthy()
        return rest
      }),
    )
  }

  async function sent(make: () => CardT, press: Press): Promise<string> {
    const card = make()
    const client = setup({ cards: [card] })
    client.store.setState((s) => ({
      ...s,
      presence: {
        ...s.presence,
        features: [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_2_FEATURE, ALWAYS_ALLOW_TOOLS_FEATURE],
      },
    }))
    renderWith(<LiveCard id={card.id} />, client)
    await press(userEvent.setup())
    const out = await frames(client)
    cleanup()
    endDropTaps() // a closed Details drops the taps of the next moment; the next round starts without that
    return out
  }

  /** A high-risk card approved from its notification: the shell holds a one-time token for what it showed. */
  async function sentFromNotification(): Promise<string> {
    resetArmForTests()
    resetPushApproveForTests()
    const card = makeCard({
      id: ID,
      kind: 'decision',
      risk: 'high',
      title: 'Delete the old builds',
      destination: [],
      body: 'Removes 14 build folders.',
      fields: [],
      primary_label: 'Delete',
      kill_label: 'Keep them',
    })
    const client = setup({ cards: [card] })
    const config = client.store.getState().config as Parameters<typeof noticeSubtitle>[1]
    const shown = shownHash(cardNotice(card).text, noticeSubtitle(card.thread_id, config))
    ;(globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { TalosPush: { claimApprove: async () => ({ shown }), addListener: () => ({ remove() {} }) } },
    }
    armCard(card.id, Date.now(), TOKEN)
    renderWith(<CardDeepLink />, client, `/card/${card.id}`, '/card/:id')
    const out = await frames(client)
    cleanup()
    endDropTaps() // a closed Details drops the taps of the next moment; the next round starts without that
    return out
  }

  describe('what the other answers send', () => {
    it.each(cases)('%s: the same on a phone and a computer', async (_name, make, press) => {
      phoneWidth(false)
      const computer = await sent(make, press)
      phoneWidth(true)
      const phone = await sent(make, press)
      expect(phone).toBe(computer)
    })

    it('approve from a notification: the same on a phone and a computer', async () => {
      phoneWidth(false)
      const computer = await sentFromNotification()
      phoneWidth(true)
      const phone = await sentFromNotification()
      expect(phone).toBe(computer)
    })
  })
})
