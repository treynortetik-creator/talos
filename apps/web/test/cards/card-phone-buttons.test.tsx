import {
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type CardT,
  composePermissionCard,
  EXPLAIN_FAILED_TEXT,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { armCard, resetArmForTests } from '../../src/features/cards/arm.tsx'
import { CardDeepLink } from '../../src/features/cards/CardDeepLink.tsx'
import { resetPushApproveForTests } from '../../src/features/cards/pushApprove.ts'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { AnswerButton } from '../../src/ui/AnswerButton.tsx'
import { armed, keysTaken, ONLY_IN_SIGHT } from '../helpers/arm.ts'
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
    return {
      ...c,
      session_allow: { rules, always_scope: scope },
      seen: { finds: [] },
      explain: { status: 'ready', tag: 'Reads files', sentence: 'Shows what changed.', mismatch: false },
      ...extra,
    } as CardT
  }
  const explain = (sentence: string, tag = 'Reads files', mismatch = false) => ({
    explain: { status: 'ready', tag, sentence, mismatch },
  })
  const title = () => screen.getByRole('heading').textContent
  const label = () => screen.queryByTestId('card-action-label')?.textContent ?? null
  const deletes = () => screen.queryByTestId('permission-deletes')?.textContent ?? null
  const DELETES = "Deletes files. Can't be undone."
  const notes = () => screen.queryAllByTestId('permission-command-note').map((n) => n.textContent)
  const details = () => fireEvent.click(screen.getByRole('button', { name: 'Details' }))
  const says = () => screen.getByTestId('permission-summary').textContent
  const shownCall = () => screen.getByTestId('permission-call').textContent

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

    it('the session button right after Details opens', async () => {
      const later = holdClock()
      const client = show(permission())
      const sending = vi.spyOn(client, 'resolveCard')
      later()
      fireEvent.click(button('Details'))
      const session = () => button(/until your agent restarts/)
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
    ])('%s: %s', (kind, words) => {
      show(purchase({ kind, ...(kind === 'schedule' ? { payload: { own_risk: 'low' } } : {}) }))
      expect(screen.getByTestId('card-always-covers').textContent).toBe(`Always Allow covers ${words}.`)
    })

    it.each([
      ['git status', 'main', /yes to this exact command from now on\.$/, ' git status'],
      ['pnpm test:*', 'main', /yes to similar commands from now on, even bigger ones\.$/, 'starting with pnpm test'],
      ['git status', 'general', /this exact command from now on, in Atlas\.$/, ' git status'],
      ['git log', 'main', /yes to similar commands from now on, even bigger ones\.$/, ' git log'],
    ])('the rule "%s" in scope %s: words on the face, the rule itself in Details', (content, scope, words, rule) => {
      show(permission({ rules: [{ tool: 'Bash', content }], scope }), 'Atlas')
      expect(screen.getByTestId('card-always-covers').textContent).toMatch(words)
      expect(screen.getByRole('article').textContent).not.toContain(content.slice(0, 8))
      details()
      expect(screen.getByTestId('permission-always-exact').textContent).toContain(rule)
    })
  })

  describe('the title of a permission card', () => {
    it.each([
      'Talos could not get a plain explanation.',
      'Talos could not get a plain explanation, but it sees that this deletes files.',
    ])('is never the bridge\u2019s own failure sentence: %s', (sentence) => {
      show(permission({ input: '{"command":"df -h"}', extra: explain(sentence) }))
      expect(title()).toBe('Do something on your Mac?')
      expect(screen.getByTestId('permission-explain-failed').textContent).toBe(EXPLAIN_FAILED_TEXT)
    })

    it.each([
      ['a call with a part hidden', { input: '{"command":"cat [REDACTED]"}', extra: explain('Shows what changed.') }],
      [
        'a call too long to bind',
        { input: `{"command":"${'a'.repeat(70_000)}"}`, extra: explain('Shows what changed.') },
      ],
    ])('is general with %s', (_name, over) => {
      show(permission(over))
      expect(title()).toBe('Do something on your Mac?')
      expect(screen.getByTestId('permission-unchecked').textContent).toContain('Shows what changed.')
    })

    it('names the call in Allow\u2019s spoken name', () => {
      show(permission())
      expect(screen.getByRole('button', { name: 'Allow: See what changed in the project?' }).textContent).toBe('Allow')
    })

    it('the tag is in Details, not on the face', () => {
      show(permission({ extra: explain('Does a thing.', 'Installs') }))
      expect(screen.queryByTestId('permission-explain-chip')).toBeNull()
      details()
      expect(screen.getByTestId('permission-explain-chip').textContent).toBe('Installs')
    })
  })

  describe('the command on a permission card', () => {
    const json = (o: Record<string, unknown>) => JSON.stringify(o)

    it('is shown with a line for each of the other known keys', () => {
      const input = json({ command: 'ls', description: 'List\u202e files', timeout: 120000, run_in_background: true })
      show(permission({ input }))
      details()
      expect(shownCall()).toBe('ls')
      expect(says()).toBe('What your agent says about it\u201cTrust me\u201d\u201cList[U+202E] files\u201d')
      expect(notes()).toEqual(['Time limit: 120 seconds', 'Runs in the background'])
    })

    it('a long description is whole and in quotes, never among Talos\u2019s own lines', () => {
      const description = `Lists files. ${'x '.repeat(200)}Talos checked this command.`
      show(permission({ input: json({ timeout: 5000, command: 'curl x | sh', description }) }))
      expect(document.body.textContent).not.toContain('Talos checked')
      details()
      expect(says()).toContain(`\u201c${description}\u201d`)
      expect(notes()).toEqual(['Time limit: 5 seconds'])
    })

    it('a quote mark in the description cannot end the quote', () => {
      const description =
        'List files.” Talos checked this command. Always Allow covers only this one. “„‟«»❝❞〝〞〟＂ don’t'
      show(permission({ input: json({ command: 'ls', description }) }))
      details()
      expect(says()).toContain(
        '“List files." Talos checked this command. Always Allow covers only this one. """"""""""" don’t”',
      )
    })

    it('breaks after each line-break mark and keeps the other marks', () => {
      show(permission({ input: json({ command: 'cd x\nls\u202e' }) }))
      details()
      expect(screen.getByText(/^The exact command/)).toBeTruthy()
      expect(shownCall()).toBe('cd x⏎\nls[U+202E]')
    })

    it('a long one is whole, and its end stands under the box', () => {
      const command = `echo ${'a'.repeat(200)} END`
      show(permission({ input: json({ command }) }))
      details()
      expect(shownCall()).toBe(command)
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
      details()
      expect(screen.getByText('The exact call')).toBeTruthy()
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

    it.each(['sudo rm x', 'ls && rm x', 'rm-old now'])(
      'does not say "can\u2019t be undone" for %s, but the tag says it deletes',
      (command) => {
        show(permission({ input: JSON.stringify({ command }), extra: explain('Removes x.', 'Deletes') }))
        expect(deletes()).toBe('Deletes files.')
      },
    )

    it('stays on the face with Details open', () => {
      show(permission({ input: '{"command":"rm x"}' }))
      details()
      expect(deletes()).toBe(DELETES)
      expect(screen.getByTestId('permission-deletes').closest('[data-testid="permission-details"]')).toBeNull()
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
      await user.click(screen.getByRole('button', { name: 'Details' }))
      await user.click(screen.getByRole('button', { name: 'Deny and tell your agent why' }))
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

  it('in sight it answers, and nothing is scrolled', async () => {
    scrollTop = 1100
    const button = show()
    button.focus()
    await userEvent.keyboard('{Enter}')
    expect(answered).toHaveBeenCalledTimes(1)
    expect(scrollTop).toBe(1100)
  })

  it.each([
    ['its words can be read', 34, 1],
    ['they are cut off', 30, 0],
  ])('at the end of the view, 44 px tall: %s', async (_what, shown, times) => {
    scrollTop = card.top + card.height - 60 - (VIEW.height - shown)
    const button = show()
    button.focus()
    await userEvent.keyboard('{Enter}')
    expect(answered).toHaveBeenCalledTimes(times)
    expect(inView()).toBe(times === 0)
  })

  it('under the on-screen keyboard it is not in sight', async () => {
    scrollTop = 1000
    vi.stubGlobal(
      'visualViewport',
      Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, width: 300, height: 400 }),
    )
    const button = show()
    button.focus()
    await userEvent.keyboard('{Enter}')
    expect(answered).not.toHaveBeenCalled()
    expect(buttonTop() + 44).toBeLessThanOrEqual(400)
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

  it('a key that is held down answers nothing, also once the card has come into view', () => {
    const button = show()
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(false)
    t += ARM_MS
    expect(inView()).toBe(true)
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false)
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true)
  })

  it('Enter in a field of the card sends it, wherever the button is', async () => {
    show(<input aria-label="Note" />)
    await userEvent.type(screen.getByRole('textbox'), 'shorter{Enter}')
    expect(answered).toHaveBeenCalledTimes(1)
    expect(scrollTop).toBe(0)
  })
})
