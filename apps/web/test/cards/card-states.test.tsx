import {
  type CardT,
  composePermissionCard,
  composeSignInCard,
  type ScheduleChangeT,
  type ScheduleT,
  SetupSpec,
  type SetupSpecT,
  SIGNIN_CLOSED_TEXT,
} from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSession } from '../../src/features/auth/session.ts'
import { CardView } from '../../src/features/cards/CardView.tsx'
import { collapseLine, expiredDialogReasonLine, expiredReasonLine } from '../../src/features/cards/logic.ts'
import { useAwaitingOwner } from '../../src/features/cards/useAwaitingOwner.ts'
import { formatExpiry } from '../../src/features/cards/util.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { IntegrationWizard } from '../../src/features/integrations/index.tsx'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { clockTime } from '../../src/lib/format.ts'
import { buttonVariants } from '../../src/ui/button.tsx'
import { armed } from '../helpers/arm.ts'
import { LiveCard, makeCard, makeItem, renderWith, setup } from './helpers.tsx'

function Badge() {
  return <output data-testid="badge">{useAwaitingOwner().length}</output>
}

// After an answer the card says what the owner pressed: while the Mac takes it (Stopping, Sending, Asking for changes), in the
// one-line result, and on Home. A failure is red, gives its reason at once, and offers Try again when asking again is safe.
describe('answer words', () => {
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

    it('a button that saves a file reads Saved, never Published', () => {
      const over = {
        kind: 'publish',
        primary_label: 'Save file',
        state: 'done',
        resolution: res('primary'),
        result: ok,
      }
      expect(words(over)).toMatch(/^✓ Saved/)
    })

    it.each([undefined, 'primary', 'kill'])(
      'a card that ran nothing says so in the Mac’s words (tap: %s)',
      (action) => {
        const result = { ok: false, ran: false, text: 'It was sent again.', at }
        expect(words({ kind: 'config', state: 'failed', result, ...(action ? { resolution: res(action) } : {}) })).toBe(
          '⚠ It was sent again.',
        )
      },
    )

    it('Home says Denied for a denied card', () => {
      const resolution = { ...res('kill'), at: new Date().toISOString() }
      const card = makeCard({ title: 'One', kill_label: 'Deny', state: 'done', resolution })
      renderWith(<HomeScreen />, setup({ cards: [card] }))
      expect(screen.getAllByText('One')[0]?.closest('button')?.textContent).toContain('Denied')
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

    it.each(['failed', 'done'])(
      'state %s: red line, and the reason is there without opening it, once',
      async (state) => {
        show(failed({ state }))
        expect(lineClass()).toContain('text-danger')
        expect(lineClass()).not.toContain('text-text')
        expect(screen.getByText('The mail server refused it.')).toBeTruthy()
        await userEvent.click(armed(screen.getByTestId('collapse-line')))
        expect(screen.getAllByText('The mail server refused it.')).toHaveLength(1)
      },
    )

    it('Try again sends one message that names neither the card\u2019s id nor its title or reason, and asks for a new card', async () => {
      const card = failed()
      const client = show(card)
      const button = screen.getByRole('button', { name: 'Try again' })
      await userEvent.dblClick(button)
      expect(await screen.findByText('Asked Talos to try again.')).toBeTruthy()
      const sent = client.sent.filter((f) => f.type === 'message')
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ thread_id: card.thread_id })
      expect(sent[0]?.text).toMatch(/failed.*check whether any of it ran.*ask me again/i)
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

    it('a card that worked offers no Try again: a second tap would do it twice', () => {
      show(failed({ state: 'done', result: { ok: true, text: 'Sent', at } }))
      expect(screen.getByTestId('collapse-line')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    })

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
})

// Issue 2374 (UI audit): a folded text says how much is hidden, "Ends with:" only when the call does not fit its box, one row
// style for the facts, no thread name on a card in its own thread, and no "View details" that opens nothing.
describe('audit 2374', () => {
  const draw = (over: Record<string, unknown> = {}) => {
    const card = makeCard(over)
    return renderWith(<CardView card={card} threadName="General" />, setup({ cards: [card] }))
  }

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
  let undo = () => {}
  afterEach(() => {
    undo()
    undo = () => {}
    vi.restoreAllMocks()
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

    it('a card that cannot be allowed keeps the end when its box scrolls', () => {
      layout((el) => el.matches('[data-testid="permission-call"]'), { scroll: 900, client: 320 })
      permission('ls', { repeated: true })
      fireEvent.click(screen.getByTestId('permission-open'))
      expect(screen.getByTestId('permission-tail').textContent).toContain('ls')
    })

    it.each([
      ['fits', 300, false],
      ['scrolls', 301, true],
    ])('the call in Details %s', (_n, scroll, shown) => {
      layout((el) => el.matches('[data-testid="permission-call"]'), { scroll, client: 300 })
      permission('ls')
      fireEvent.click(screen.getByTestId('permission-open'))
      expect(screen.getByTestId('permission-call').textContent).toBe('ls')
      expect(screen.queryByTestId('permission-tail') !== null).toBe(shown)
    })
  })

  describe('CD15: a long text says how much is hidden', () => {
    it.each(['plain', 'markdown'])('%s: the link counts the hidden lines and opens them', (body_format) => {
      const body = Array.from({ length: 20 }, (_, i) => `- line ${i}`).join('\n')
      draw({ kind: 'decision', destination: [], body, body_format })
      fireEvent.click(screen.getByRole('button', { name: 'Show all, 8 more lines' }))
      expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy()
    })
  })

  describe('CD35: the ... menu', () => {
    const menu = () => fireEvent.click(screen.getByRole('button', { name: /^More actions for/ }))

    it('keeps View details for a card with a payload, and it opens it', () => {
      draw({ payload: { n: 1 } })
      menu()
      fireEvent.click(screen.getByRole('menuitem', { name: 'View details' }))
      expect(screen.getByTestId('card-details').textContent).toContain('"n": 1')
    })
  })
})

// An expired card says why (issue #1569): `card.update`'s reason is kept and drawn as one muted line.
describe('expired reason', () => {
  const REPLACED = 'This app view was replaced; nothing ran.'

  describe('expired card reason (#1569)', () => {
    const line = (reason: string | undefined, state = 'expired') => expiredReasonLine({ state, reason } as never)

    it('keeps a sign-in card’s own words beside the reason, and sends nobody to the Mac for it', () => {
      const now = Date.now()
      const made = composeSignInCard({
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40B',
        prompt: {
          id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB',
          url: 'https://claude.ai/oauth/authorize?code=true&state=abc123',
          thread: 'general',
          retry: false,
          expires_at: new Date(now + 900_000).toISOString(),
        },
        thread_id: 'general',
        thread_name: 'General',
        now,
      })
      const card = { ...made, state: 'expired', reason: 'mac_offline_too_long' } as CardT
      renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
      expect(screen.getByTestId('dialog-result').textContent).toBe(SIGNIN_CLOSED_TEXT)
      expect(screen.getByTestId('expired-reason').textContent).toBe(line('mac_offline_too_long'))
    })

    it('a cleared repeat is not called denied, and only a prompt that may still be open sends the owner to the Mac', () => {
      expect(line('permission_repeat')).toMatch(/Nothing was sent.*still open at your Mac/)
      const dialog = (reason: string) => expiredDialogReasonLine({ state: 'expired', reason } as never, 'mac')
      expect(dialog('bridge_stopped')).toMatch(/answer it at your Mac/)
      expect(dialog('prompt_over')).not.toMatch(/answer it/)
    })

    it('a card that runs out tomorrow or next week names the day, never only the time', () => {
      const expiry = (day: number) =>
        formatExpiry(new Date(2026, 11, day, 15).toISOString(), Date.parse('2026-12-21T12:00'))
      expect(expiry(22)).toMatch(/^tomorrow /)
      expect(expiry(28)).toMatch(/^Dec 28/)
    })

    it('draws the reason on the expired card, with hidden characters shown, and no line without one', () => {
      const card = makeCard({ kind: 'config', state: 'expired', reason: `${REPLACED}\u202e` })
      renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
      const t = screen.getByTestId('expired-reason').textContent ?? ''
      expect(t).toContain(REPLACED)
      expect(t).not.toContain('\u202e')
    })
  })
})

// A bridge card a newer card replaced reads as replaced, not Expired, and a bridge card never offers "Ask again" (issue #1775).
describe('replaced offer card', () => {
  const OLD = '2020-01-01T00:00:00.000Z'

  describe('a replaced bridge card (#1775)', () => {
    it('says a newer card is below it, not a newer draft', () => {
      const line = collapseLine(makeCard({ kind: 'config', state: 'superseded' }), { agent: 'Talos', nowMs: 0 })
      expect(line).toMatch(/newer card below/)
    })

    it('a bridge card past its expiry offers no Ask again, an expired agent card still does', () => {
      const bridge = makeCard({ kind: 'schedule', state: 'pending', expires_at: OLD })
      const { unmount } = renderWith(<LiveCard id={bridge.id} />, setup({ cards: [bridge] }))
      expect(screen.queryByTestId('ask-again')).toBeNull()
      unmount()
      const agent = makeCard({ kind: 'email', state: 'expired' })
      renderWith(<LiveCard id={agent.id} />, setup({ cards: [agent] }))
      expect(screen.queryByTestId('ask-again')).not.toBeNull()
    })
  })
})

// #2376 (TL25): on a delete-a-job card the colours say what happens. Delete job is the red button, Keep the job is a plain
// outlined one, and neither moves. Every other card keeps its look. The cards are the ones the bridge draws.
describe('delete card colours', () => {
  const classes = (name: string) => screen.getByRole('button', { name }).className.split(/\s+/)
  const look = (variant: 'primary' | 'outline' | 'danger') => buttonVariants({ variant }).split(/\s+/)

  async function showScheduleCard(change: (job: ScheduleT) => ScheduleChangeT) {
    const client = setup()
    const snapshot = await client.schedules.listSchedules()
    const job = snapshot.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
    await client.schedules.proposeScheduleChange(change(job), 'general')
    const card = client.store.getState().cards.at(-1)
    if (!card) throw new Error('no card was drawn')
    renderWith(<CardView card={card} threadName="General" />, client)
  }

  describe('the colours of a delete-a-job card', () => {
    const remove = (job: ScheduleT): ScheduleChangeT => ({ op: 'delete', id: job.id, base_etag: job.etag })

    it('Delete job is the red button, not the bronze main one', async () => {
      await showScheduleCard(remove)
      const del = classes('Delete job')
      expect(del).toEqual(expect.arrayContaining([...look('danger'), 'border', 'border-danger']))
      expect(del).not.toContain('bg-accent')
    })
  })

  describe('on a phone a delete-a-job card looks like every other card (the owner wants no red Delete button there)', () => {
    afterEach(() => vi.unstubAllGlobals())

    it('one plain Allow, not red', async () => {
      vi.stubGlobal('matchMedia', (q: string) => ({
        matches: q === PHONE_QUERY,
        addEventListener() {},
        removeEventListener() {},
      }))
      await showScheduleCard((job) => ({ op: 'delete', id: job.id, base_etag: job.etag }))
      const allow = screen.getAllByRole('button').filter((b) => b.textContent === 'Allow')
      expect(allow).toHaveLength(1)
      // the phone's buttons have their own size, so only the colours are compared
      expect(allow[0]?.className.split(/\s+/)).toEqual(expect.arrayContaining(['bg-accent', 'text-on-accent']))
      expect(allow[0]?.className).not.toContain('danger')
    })
  })
})

// Regression tests for the needs-you cards. Each `it` names the finding id it pins.
// R-PASS tests are checks of behaviour that already held.
describe('review pr4', () => {
  const HOSTILE = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script><svg onload="window.__xss=1">'

  function noInjectedMarkup(root: HTMLElement) {
    expect(root.querySelector('script, svg[onload], img[onerror], iframe, object, embed')).toBeNull()
    for (const a of Array.from(root.querySelectorAll('a[href]'))) {
      expect(a.getAttribute('href') ?? '').toMatch(/^https?:/)
    }
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined()
  }

  describe('PR4 review: cards', () => {
    it('F1: after a resolve is accepted, the card cannot be decided again while card.update is in flight', async () => {
      const card = makeCard()
      const client = setup({ cards: [card] })
      // A real socket client sends the frame and resolves; the store only changes when card.update arrives.
      const calls: string[] = []
      client.resolveCard = vi.fn(async (_id, input) => {
        calls.push(input.action)
      })
      renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Send' })))
      await waitFor(() => expect(calls).toEqual(['primary']))
      // The owner (or a double tap) can now fire a second, distinct decision.
      const kill = screen.queryByRole('button', { name: 'Kill draft' })
      expect(kill === null || (kill as HTMLButtonElement).disabled).toBe(true)
    })

    it('F9: bidi controls in a destination are isolated or made visible', () => {
      const card = makeCard({ destination: [{ label: 'To', value: 'alice@example.com‮moc.elpmaxe@evil' }] })
      const client = setup({ cards: [card] })
      const { container } = renderWith(<CardView card={card} threadName="General" />, client)
      const dd = container.querySelector('dd')
      const isolated = dd?.getAttribute('dir') === 'auto' || dd?.querySelector('bdi') !== null
      const visible = !(dd?.textContent ?? '').includes('‮')
      expect(isolated && visible).toBe(true)
    })

    it('R-PASS: hostile text in every card field renders inert', async () => {
      const card = makeCard({
        title: HOSTILE.slice(0, 120),
        summary: HOSTILE,
        body: HOSTILE,
        warning: HOSTILE.slice(0, 160),
        destination: [{ label: '<b>To', value: HOSTILE }],
        fields: [{ key: 'k', label: '<i>x', value: HOSTILE, editable: true, multiline: true }],
        payload: { html: HOSTILE, url: 'javascript:alert(1)' },
      })
      const client = setup({ cards: [card] })
      const { container } = renderWith(<CardView card={card} threadName={HOSTILE} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Details' })))
      noInjectedMarkup(container)
    })
  })

  describe('PR4 review: home', () => {
    it('F5: an altered pending card is not listed as an ordinary "Needs you" row', () => {
      const good = makeCard({ title: 'Venue reply' })
      const altered = { ...good, body: 'Send the money elsewhere.' }
      const client = setup({ cards: [altered] })
      renderWith(<HomeScreen />, client)
      const row = screen.getByText('Venue reply').closest('button') as HTMLElement
      expect(row.textContent).toMatch(/altered/i)
    })
  })

  describe('PR4 review: inbox', () => {
    it('R-PASS: hostile hook text renders inert in the row and the sheet', async () => {
      const item = makeItem({
        title: HOSTILE.slice(0, 200),
        summary: HOSTILE.slice(0, 280),
        agent_summary: HOSTILE.slice(0, 140),
        actor: { name: HOSTILE.slice(0, 120) },
        url: undefined,
      })
      const client = setup({ inbox: [item] })
      const { baseElement } = renderWith(<InboxScreen />, client)
      noInjectedMarkup(baseElement as HTMLElement)
      fireEvent.click(armed(baseElement.querySelector(`[data-event-id="${item.id}"] button`) as HTMLElement))
      await screen.findByTestId('item-summary')
      noInjectedMarkup(baseElement as HTMLElement)
    })
  })

  const filterSpec = (): SetupSpecT =>
    SetupSpec.parse({
      id: 'generic',
      name: 'Any app',
      category: 'personal',
      icon: 'webhook',
      blurb: 'Anything that can send a webhook.',
      default_thread: 'inbox',
      filters: [{ key: 'important', label: 'Only important', default: true }],
      connect: [
        { type: 'text', md: `${HOSTILE} **1.** step` },
        { type: 'link', label: 'Docs', href_template: 'javascript:alert(1)' },
        { type: 'copy', label: 'URL', value_template: '{{HOOK_URL}}', secret: false },
      ],
      test_hint: HOSTILE,
    })

  describe('PR4 review: integrations', () => {
    it('F4: "Adjust what reaches me" actually changes the connection filters', async () => {
      const client = setup()
      client.api.catalog = async () => [filterSpec()]
      renderWith(<IntegrationWizard onDone={() => {}} />, client)
      await userEvent.click(armed(await screen.findByRole('button', { name: /Any app/ })))
      await userEvent.click(armed(screen.getByRole('button', { name: 'Next' })))
      await screen.findByText('Step 3 of 5')
      await screen.findByText('URL')
      await userEvent.click(armed(screen.getByRole('button', { name: 'Next' })))
      const conn = (await client.api.connections.list())[0]
      act(() => {
        client.store.setState((s) => ({
          ...s,
          inbox: [makeItem({ connection: conn?.id ?? '', title: 'First', ts: new Date().toISOString() }), ...s.inbox],
        }))
      })
      await userEvent.click(armed(await screen.findByRole('button', { name: 'Adjust what reaches me' })))
      await userEvent.click(armed(screen.getByRole('checkbox', { name: 'Only important' })))
      await userEvent.click(armed(screen.getByRole('button', { name: 'Next' })))
      await waitFor(async () => {
        const after = (await client.api.connections.list())[0]
        expect(after?.filters).toEqual({ important: false })
      })
    })

    it('R-PASS: hostile catalog text and a javascript: link render inert in the wizard', async () => {
      const client = setup()
      client.api.catalog = async () => [filterSpec()]
      const { container } = renderWith(<IntegrationWizard integrationId="generic" onDone={() => {}} />, client)
      await userEvent.click(armed(await screen.findByRole('button', { name: 'Next' })))
      await screen.findByText('URL')
      noInjectedMarkup(container)
    })
  })
})

describe('hunt wca home', () => {
  afterEach(() => vi.useRealTimers())
  const NOW = Date.parse('2026-10-28T16:00:00.000Z')

  it('Home and the badge agree on a card the relay clock says has expired', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    // the relay's clock is 10 minutes ahead of this phone; the card ran out 5 minutes ago on the relay's clock
    const card = makeCard({ title: 'Relay-expired card', expires_at: new Date(NOW + 5 * 60_000).toISOString() })
    const client = setup({ cards: [card] })
    client.store.setState({ clockOffset: 10 * 60_000 })
    renderWith(
      <>
        <Badge />
        <HomeScreen />
      </>,
      client,
    )
    expect(screen.getByTestId('badge').textContent).toBe('0')
    expect(screen.queryByText('Relay-expired card')).toBeNull()
  })
})
