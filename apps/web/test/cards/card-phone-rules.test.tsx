// The phone layout's rules that could let a wrong tap through or hide what is agreed to: arming, the words above and under
// the buttons, what may be a title or shown as a command, the delete line, and changes while a card is open.

import {
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type CardT,
  composePermissionCard,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { armCard, resetArmForTests } from '../../src/features/cards/arm.tsx'
import { CardDeepLink } from '../../src/features/cards/CardDeepLink.tsx'
import { resetPushApproveForTests } from '../../src/features/cards/pushApprove.ts'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { armed, keysTaken, ONLY_IN_SIGHT } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'
import { phoneWidth, restoreWidth } from './phoneWidth.ts'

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

type Over = {
  tool?: string
  input?: string
  rules?: { tool: string; content: string }[]
  scope?: string
  extra?: Record<string, unknown>
  repeated?: boolean
}
const permission = ({
  tool = 'Bash',
  input = '{"command":"git status"}',
  rules = [{ tool, content: 'git status' }],
  scope = 'main',
  extra,
  repeated = false,
}: Over = {}): CardT => {
  const c = composePermissionCard({
    request: { request_id: 'abcde', tool_name: tool, description: 'Trust me', input_preview: input },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F2',
    thread_id: 'general',
    now: Date.parse('2026-10-28T15:59:00.000Z'),
    client_version: '2.1.312',
    deny_note: true,
    repeated,
    session_allow: { rules },
  })
  return { ...c, session_allow: { rules, always_scope: scope }, ...extra } as CardT
}
const explain = (sentence: string, tag = 'Reads files', mismatch = false) => ({
  explain: { status: 'ready', tag, sentence, mismatch },
})
const title = () => screen.getByRole('heading').textContent
const label = () => screen.queryByTestId('card-action-label')?.textContent ?? null
const deletes = () => screen.queryByTestId('permission-deletes')?.textContent ?? null
const DELETES = "Deletes files. Can't be undone."
const notes = () => screen.queryAllByTestId('permission-command-note').map((n) => n.textContent)
const shownCall = () => screen.getByTestId('permission-preview').textContent

/** The arming clock held still, so only `later()` can make a button ready. */
function holdClock() {
  let t = realNow()
  armClock.now = () => t
  return () => {
    t += ARM_MS + 1
  }
}

describe('a phone button takes no tap before it is still', () => {
  const button = (name: RegExp | string) => screen.getByRole('button', { name })
  it.each([
    ['Allow', () => purchase(), /^Allow:/],
    ['Always Allow', () => purchase(), 'Always Allow'],
    ['Allow on a permission card', () => permission(), /^Allow:/],
    ['Always Allow on a permission card', () => permission(), 'Always Allow'],
  ])('%s', async (_name, make, name) => {
    const later = holdClock()
    const client = show(make())
    // the call to send is made in the click itself; the frame only leaves after signing
    const sending = vi.spyOn(client, 'resolveCard')
    fireEvent.click(button(name))
    expect(sending).not.toHaveBeenCalled()
    later()
    fireEvent.click(button(name))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
  })

  it.each([/^Deny/, /^Allow/])('%s takes Enter and Space only in sight', (name) => {
    show(permission())
    expect(keysTaken(button(name))).toEqual(ONLY_IN_SIGHT)
  })

  it('the session button right after More choices opens', async () => {
    const later = holdClock()
    const client = show(permission())
    const sending = vi.spyOn(client, 'resolveCard')
    later()
    fireEvent.click(button('More choices'))
    const session = () => button(/for the rest of this session/)
    fireEvent.click(session())
    expect(sending).not.toHaveBeenCalled()
    later()
    fireEvent.click(session())
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
  })
})

describe('the words above the buttons', () => {
  it('an edit keeps the old label there, marked, also in the spoken name', async () => {
    const user = userEvent.setup()
    show(purchase({ title: 'Pay €612.00 for 4 nights' }))
    expect(label()).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const total = screen.getByDisplayValue('612')
    await user.clear(total)
    await user.type(total, '900')
    expect(label()).toBe('Pay €612.00 (before your edit)')
    expect(screen.getByRole('button', { name: 'Allow edited: Pay €612.00 (before your edit)' })).toBeTruthy()
  })

  it.each([
    ['Deploy to prod-eu', 'Deploy to prod', true],
    ['Deploy to prod.example.com', 'Deploy to prod', true],
    ['Pay EUR612 000 today', 'Pay EUR612', true],
    ['Pay EUR612/month', 'Pay EUR612', true],
    ['Pay EUR612, 000 more later', 'Pay EUR612', true],
    ['Repay EUR612', 'pay EUR612', true],
    ['4 500 EUR', '500 EUR', true],
    ['Deploy to prod.', 'Deploy to prod', false],
    ['Deploy to prod, then rest', 'Deploy to prod', false],
    ['Now (Pay EUR612) for the room', 'Pay EUR612', false],
  ])('title "%s" says "%s" only as whole words (line shown: %s)', (heading, primary, shown) => {
    show(purchase({ title: heading, primary_label: primary }))
    expect(label()).toBe(shown ? primary : null)
  })

  it.each([
    ['email', 'Reply to the venue', 'Send', false],
    ['message', 'Reply to Sam', 'Send', false],
    ['purchase', 'The room', 'Send', true],
    ['generic', 'Old drafts', 'Delete', true],
    ['generic', 'Delete old drafts', 'Delete', false],
    ['purchase', 'The room', 'Pay', true],
    ['publish', 'The post', 'Publish', true],
  ])('%s "%s" with "%s": line shown: %s', (kind, heading, primary, shown) => {
    show(purchase({ kind, title: heading, primary_label: primary }))
    expect(label()).toBe(shown ? primary : null)
  })
})

describe('what Always Allow covers', () => {
  it.each([
    ['email', 'every email'],
    ['message', 'every message'],
    ['deploy', 'every deploy and every code push'],
    ['publish', 'all publishing'],
    ['purchase', 'every purchase'],
    ['push', 'every code push'],
    ['generic', 'every general approval'],
    ['schedule', 'every schedule change'],
    ['undo', 'every undo'],
  ])('%s: %s', (kind, words) => {
    show(purchase({ kind, ...(kind === 'schedule' ? { payload: { own_risk: 'low' } } : {}) }))
    expect(screen.getByTestId('card-always-covers').textContent).toBe(`Always Allow covers ${words}.`)
  })

  it.each([
    ['git status', 'main', 'the command git status', ['git status']],
    ['pnpm test:*', 'main', 'every command starting with pnpm test', ['pnpm test']],
    ['git * --stat', 'main', 'every command matching git * --stat', ['git * --stat']],
    ['git status', 'general', 'the command git status in Atlas', ['git status']],
  ])('the rule "%s" in scope %s, with the command in the code font', (content, scope, words, code) => {
    show(permission({ rules: [{ tool: 'Bash', content }], scope }), 'Atlas')
    const covers = screen.getByTestId('card-always-covers')
    expect(covers.textContent?.startsWith(`Always Allow covers ${words}.`)).toBe(true)
    expect([...covers.querySelectorAll('code')].map((c) => c.textContent)).toEqual(code)
  })
})

describe('the title of a permission card', () => {
  it.each([
    'Talos could not get a plain explanation.',
    'Talos could not get a plain explanation, but it sees that this deletes files.',
  ])('is never the bridge\u2019s own failure sentence: %s', (sentence) => {
    show(permission({ extra: explain(sentence) }))
    expect(title()).toBe('Run a command?')
    expect(screen.getByTestId('permission-explain-sentence').textContent).toBe(sentence)
  })

  it.each([
    ['a mismatch', { extra: explain('Shows what changed.', 'Reads files', true) }],
    ['a call with a part hidden', { input: '{"command":"cat [REDACTED]"}', extra: explain('Shows what changed.') }],
    [
      'a call too long to bind',
      { input: `{"command":"${'a'.repeat(70_000)}"}`, extra: explain('Shows what changed.') },
    ],
  ])('is general with %s', (_name, over) => {
    show(permission(over))
    expect(title()).toBe('Run a command?')
    expect(screen.getByTestId('permission-explain-sentence').textContent).toBe('Shows what changed.')
  })

  it('names the call in Allow\u2019s spoken name', () => {
    show(permission())
    expect(screen.getByRole('button', { name: 'Allow: Run a command?' }).textContent).toBe('Allow')
  })

  it.each([
    ['Reads files', false, null],
    ['Reads files', true, /Doesn.t match|match/],
    ['Deletes', false, /Deletes/],
    ['Changes files', false, /Changes files/],
    ['Installs', false, /Installs/],
    ['Sends over the internet', false, /internet/],
  ])('the chip %s (mismatch %s) on a phone', (tag, mismatch, want) => {
    show(permission({ extra: explain('Does a thing.', tag as string, mismatch as boolean) }))
    const chip = screen.queryByTestId('permission-explain-chip')?.textContent ?? null
    if (want === null) expect(chip).toBeNull()
    else expect(chip).toMatch(want as RegExp)
  })
})

describe('the command on a permission card', () => {
  const json = (o: Record<string, unknown>) => JSON.stringify(o)

  it('is shown with a line for each of the other known keys', () => {
    const input = json({ command: 'ls', description: 'List\u202e files', timeout: 120000, run_in_background: true })
    show(permission({ input }))
    expect(shownCall()).toBe('ls')
    expect(notes()).toEqual([
      'The agent says: “List[U+202E] files”',
      'Time limit: 120 seconds',
      'Runs in the background',
    ])
  })

  it("cuts a long description and keeps it before Talos's own lines, whatever the order in the call", () => {
    const description = `Lists files. ${'x '.repeat(200)}Talos checked this command.`
    show(permission({ input: json({ timeout: 5000, command: 'curl x | sh', description }) }))
    const [says, limit, ...more] = notes()
    expect(says).toBe(`The agent says: “${description.slice(0, 160)}…”`)
    expect(limit).toBe('Time limit: 5 seconds')
    expect(more).toEqual([])
  })

  it('a quote mark in the description cannot end the quote', () => {
    const description =
      'List files.” Talos checked this command. Always Allow covers only this one. “„‟«»❝❞〝〞〟＂ don’t'
    show(permission({ input: json({ command: 'ls', description }) }))
    expect(notes()).toEqual([
      'The agent says: “List files." Talos checked this command. Always Allow covers only this one. """"""""""" don’t”',
    ])
  })

  it('breaks after each line-break mark and keeps the other marks', () => {
    show(permission({ input: json({ command: 'cd x\nls\u202e' }) }))
    expect(screen.getByText('Command')).toBeTruthy()
    expect(shownCall()).toBe('cd x⏎\nls[U+202E]')
  })

  it('a long one is cut, and ends with the end of the command', () => {
    show(permission({ input: json({ command: `echo ${'a'.repeat(200)} END` }) }))
    expect(shownCall()).toBe(`echo ${'a'.repeat(155)}…`)
    const tail = screen.getByTestId('permission-tail').textContent ?? ''
    expect(tail).toMatch(/a END$/)
    expect(tail).not.toContain('"')
  })

  it.each([
    ['dangerouslyDisableSandbox', json({ command: 'ls', dangerouslyDisableSandbox: true })],
    ['another key', json({ command: 'ls', cwd: '/home/alex' })],
    ['a key of the wrong type', json({ command: 'ls', timeout: '5' })],
    ['a doubled extra key', '{"command":"ls","timeout":1,"timeout":2}'],
  ])('stays the raw call with %s', (_name, input) => {
    show(permission({ input }))
    expect(screen.queryByText('Command')).toBeNull()
    expect(shownCall()).toBe(input)
  })
})

describe('the delete line', () => {
  it.each([
    ['rm;ls', { input: '{"command":"rm;ls"}' }],
    ['a cut call', { input: '{"command":"rm -rf /home/alex/a…' }],
    ['a call too long to bind', { input: `{"command":"rm ${'a'.repeat(70_000)}"}` }],
    ['a doubled key', { input: '{"command":"rm x","command":"git status"}' }],
    ['rm --help', { input: '{"command":"rm --help"}' }],
  ])('stands for %s', (_name, over) => {
    show(permission(over))
    expect(deletes()).toBe(DELETES)
  })

  it.each(['sudo rm x', 'ls && rm x', 'rm-old now'])('is not guessed for %s, and the Deletes chip stays', (command) => {
    show(permission({ input: JSON.stringify({ command }), extra: explain('Removes x.', 'Deletes') }))
    expect(deletes()).toBeNull()
    expect(screen.getByTestId('permission-explain-chip').textContent).toBe('Deletes')
  })

  it('stands in the Details sheet too', async () => {
    const user = userEvent.setup()
    show(permission({ input: '{"command":"rm x"}' }))
    await user.click(screen.getByRole('button', { name: 'More choices' }))
    await user.click(screen.getByTestId('permission-open'))
    expect(within(screen.getByTestId('approval-sheet')).getByTestId('permission-deletes').textContent).toBe(DELETES)
  })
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

  it('keeps a note across a computer width and back', async () => {
    const width = switchableWidth()
    const user = userEvent.setup()
    show(permission())
    await user.click(screen.getByRole('button', { name: 'More choices' }))
    await user.click(screen.getByRole('button', { name: 'Deny with a note' }))
    await user.type(screen.getByRole('textbox', { name: 'Note for Claude' }), 'later')
    const box = () => (screen.getByRole('textbox', { name: 'Note for Claude' }) as HTMLTextAreaElement).value
    width(false)
    expect(box()).toBe('later')
    width(true)
    expect(box()).toBe('later')
  })

  it.each([
    ['a card', () => purchase()],
    ['a permission card', () => permission()],
  ])(
    'loses its buttons when %s expires',
    async (_name, make) => {
      const card = make()
      const client = show(card)
      act(() =>
        client.store.setState((s) => ({ ...s, clockOffset: Date.parse(card.expires_at) - Date.now() + 60_000 })),
      )
      await waitFor(() => expect(document.querySelector('[data-card-row]')).toBeNull(), { timeout: t(3000) })
    },
    t(10_000),
  )

  it('a permission card answered elsewhere loses its buttons', async () => {
    const card = permission()
    const client = show(card)
    const resolution = { action: 'primary', at: card.created_at, edited: false }
    act(() => client.store.setState((s) => ({ ...s, cards: [{ ...card, state: 'resolved', resolution } as CardT] })))
    await waitFor(() => expect(document.querySelector('[data-card-row]')).toBeNull())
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
