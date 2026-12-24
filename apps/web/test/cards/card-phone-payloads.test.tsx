// What a tap on a card sends must not depend on how the card is drawn. The snapshot was recorded from the cards as they were
// before the phone layout; the phone and the computer must both still send exactly it, for every kind and every action.

import {
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  CARD_KINDS,
  type CardT,
  composeDialogCard,
  composePermissionCard,
  composeSignInCard,
} from '@talos-app/protocol'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { endDropTaps } from '../../src/lib/ghostTap.ts'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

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
const deny: Press = async (c, user) => user.click(armed(button(new RegExp(`^(Deny(: .*)?|${escaped(c.kill_label)})$`))))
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
    // a schedule card offers "Always allow" only when the change's own risk is low
    const make = () => makeCard({ id: ID, kind, ...(kind === 'schedule' ? { payload: { own_risk: 'low' } } : {}) })
    return [
      [`${kind} allow`, make, primary],
      [`${kind} deny`, make, deny],
      [`${kind} edited`, make, edited],
      [`${kind} revise`, make, revise],
      ...(kind === 'decision' || kind === 'app_action' || kind === 'config'
        ? []
        : [[`${kind} always`, make, always] as Case]),
    ]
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
  it.each(cases)('%s: the same on a phone and a computer, and the same as before', async (...c) => {
    width(false)
    const computer = await sent(c)
    width(true)
    const phone = await sent(c)
    expect(phone).toBe(computer)
    expect(computer).toMatchSnapshot()
  })
})
