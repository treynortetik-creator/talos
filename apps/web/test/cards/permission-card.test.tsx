import {
  Card,
  composePermissionCard,
  EXPLAIN_FAILED_TEXT,
  EXPLAIN_GIVE_UP_MS,
  PERMISSION_DEFAULT_NO_TEXT,
  PERMISSION_DEFAULT_NO_WARNING,
  PERMISSION_DENY_NOTE_MAX,
  type PermissionExplainT,
} from '@talos-app/protocol'
import { permissionFixtures } from '@talos-app/testkit'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

// WP-C1 (docs/CLAUDE-CODE.md C3.2): the permission card. Allow is one tap on the card's face (owner, 2026-11-21); the whole call is
// behind Details, never cut by the app, with the agent's own words after it, in quotes; a card that does not show all of its
// call keeps Allow with a note saying what is missing (only a repeated id has none).
describe('cc c1 permission', () => {
  const NOW = Date.parse('2026-10-28T15:00:00.000Z')
  const make = (
    over: Partial<Parameters<typeof composePermissionCard>[0]['request']> = {},
    extra: Partial<Parameters<typeof composePermissionCard>[0]> = {},
  ) => ({
    seen: { finds: [] },
    ...composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'Run the tests',
        input_preview: '{"command": "pnpm test"}',
        ...over,
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      thread_id: 'general',
      now: NOW,
      client_version: '2.1.312',
      ...extra,
    }),
  })

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => {
    restoreIO()
  })

  const open = async () => {
    await userEvent.click(armed(screen.getByTestId('permission-open')))
    return screen.getByTestId('permission-details')
  }
  const allowBtn = () => screen.getByRole('button', { name: /^Allow/ }) as HTMLButtonElement

  describe('the compact card in the thread', () => {
    it('shows the plan and preserves additional inputs for the same signed approval', async () => {
      const plan = 'Group the photos by month.\nList the duplicates.'
      const c = make({ tool_name: 'ExitPlanMode', input_preview: JSON.stringify({ plan, allowedPrompts: [] }) })
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      expect(screen.getByRole('heading', { name: 'Review the plan' })).toBeTruthy()
      expect(
        screen.getByText(/Group the photos/, { exact: false, selector: 'div.whitespace-pre-wrap' }).textContent,
      ).toBe(plan)
      expect(screen.getByTestId('permission-plan-more').textContent).toContain('more in this than the plan')
      await userEvent.click(armed(allowBtn()))
      await waitFor(() =>
        expect(client.sent.at(-1)).toMatchObject({
          type: 'card.resolve',
          action: 'primary',
          payload_hash: c.payload_hash,
        }),
      )
    })

    it('shows Deny, Details and Allow, with the call behind Details', () => {
      const c = make({ input_preview: `${'a'.repeat(400)}; rm -rf ~` })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByTestId('permission-call')).toBeNull()
      expect(screen.queryByTestId('permission-preview')).toBeNull()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Details' })).toBeTruthy()
      expect(screen.getByRole('button', { name: /^Allow anyway/ })).toBeTruthy() // one tap, on the face
      expect(screen.queryByTestId('permission-details')).toBeNull()
    })

    it('Allow on the card face is one tap: it sends a primary resolve with the rendered hash and opens nothing', async () => {
      const c = make()
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: /^Allow:/ })))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(client.sent.at(-1)).toMatchObject({
        type: 'card.resolve',
        card_id: c.id,
        action: 'primary',
        payload_hash: c.payload_hash,
      })
      expect(client.sent.at(-1)).not.toHaveProperty('always')
      expect(screen.queryByTestId('permission-details')).toBeNull()
    })

    it('offers no Always allow (a permission rule needs Claude Code to suggest one first), even with the feature on', () => {
      const c = make()
      const client = setup({ cards: [c] })
      client.store.setState((st) => ({ ...st, presence: { ...st.presence, features: ['always-allow/1'] } }))
      renderWith(<LiveCard id={c.id} />, client)
      expect(screen.queryByRole('button', { name: /^Always allow/ })).toBeNull()
    })

    it('a card with no Allow (a repeated id) has the whole call in a scrolling box in Details', async () => {
      const c = make({}, { repeated: true })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull()
      expect(screen.getByRole('status').textContent).toContain('answer this one on your Mac')
    })

    it('Deny from the thread sends card.resolve kill with the app-computed hash', async () => {
      const c = make()
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Deny' })))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(client.sent.at(-1)).toMatchObject({
        type: 'card.resolve',
        card_id: c.id,
        action: 'kill',
        payload_hash: c.payload_hash,
      })
    })
  })

  describe('Details', () => {
    it('the same button closes it without sending anything', async () => {
      const c = make()
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await open()
      await userEvent.click(armed(screen.getByTestId('permission-open')))
      expect(screen.queryByTestId('permission-details')).toBeNull()
      expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(false)
    })

    it('opens when the card is tapped, shows the whole call, the summary and the pinned tail, and owns the screen', async () => {
      const c = make({ input_preview: 'echo <img src=x onerror=alert(1)>', description: 'Say hi **bold**' })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      const sheet = await open()
      const call = within(sheet).getByTestId('permission-call')
      expect(call.textContent).toBe(c.body)
      expect(call.querySelector('img')).toBeNull()
      expect(within(sheet).getByTestId('permission-summary').textContent).toContain('\u201cSay hi **bold**\u201d')
      expect(within(sheet).getByTestId('permission-tail').textContent).toContain('onerror=alert(1)>')
      expect(within(sheet).getByText(/^The exact command/)).toBeTruthy()
    })

    it('does not open by itself when the card is opened from a push or /card/:id (highlighted): the card is armed, Details is there', () => {
      const c = make()
      renderWith(<LiveCard id={c.id} highlighted />, setup({ cards: [c] }))
      expect(screen.queryByTestId('permission-details')).toBeNull()
      expect(screen.getByRole('button', { name: 'Details' })).toBeTruthy()
    })

    it('Allow with Details open is enabled at once and sends a primary resolve with the same hash', async () => {
      const c = make()
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await open()
      expect(allowBtn().disabled).toBe(false)
      await userEvent.click(armed(allowBtn()))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(c.risk).toBe('low')
      expect(client.sent.at(-1)).toMatchObject({
        type: 'card.resolve',
        card_id: c.id,
        action: 'primary',
        payload_hash: c.payload_hash,
      })
    })

    it('Deny with Details open sends a kill; the call need not have been read', async () => {
      const c = make({ input_preview: 'x'.repeat(5000) })
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await open()
      expect(allowBtn().disabled).toBe(false)
      const deny = screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement
      expect(deny.disabled).toBe(false)
      await userEvent.click(armed(deny))
      await waitFor(() => expect(client.sent.at(-1)).toMatchObject({ action: 'kill', card_id: c.id }))
    })

    it('hidden characters are shown as markers, CJK and emoji as they are, and the call stays approvable', async () => {
      const c = make({ input_preview: 'echo ok \u202e~ fr- mr \u6f22\u5b57 \u{1F600}' })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      const sheet = await open()
      const text = within(sheet).getByTestId('permission-call').textContent ?? ''
      expect(text).toContain('[U+202E]')
      expect(text).not.toContain('\u202e')
      expect(text).toContain('\u6f22\u5b57 \u{1F600}')
      await waitFor(() => expect(allowBtn().disabled).toBe(false))
    })
  })

  describe('Details gate nothing: no scroll gate, no zoom gate, no hint', () => {
    it('Allow is enabled with a long call unread and no IntersectionObserver at all', async () => {
      const g = globalThis as unknown as { IntersectionObserver: unknown }
      const saved = g.IntersectionObserver
      g.IntersectionObserver = undefined
      const c = make({ input_preview: 'x'.repeat(5000) })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      await open()
      expect(allowBtn().disabled).toBe(false)
      expect(screen.queryByTestId('approval-hint')).toBeNull()
      expect(screen.queryByTestId('approval-end')).toBeNull()
      g.IntersectionObserver = saved
    })
  })

  describe('Allow on every card but a repeated id (every fixture)', () => {
    for (const fx of permissionFixtures) {
      it(`${fx.name}: ${fx.allow ? 'Allow on the face' : 'Deny only'}`, () => {
        const c = make(fx.params, {
          card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E1',
          ...(fx.repeated ? { repeated: true } : {}),
        })
        renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
        expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy()
        expect(screen.queryByRole('button', { name: /^Allow/ }) !== null).toBe(fx.allow)
        if (fx.repeated) expect(screen.getByRole('status').textContent).toContain('answer this one on your Mac')
        else if (fx.hidden.length > 0)
          expect(screen.getByRole('status').textContent).toContain("Part of this isn't shown here.")
      })
    }

    it('an old Claude Code (below 2.1.234) says so and keeps the way to Allow', () => {
      const c = make({}, { client_version: '2.1.210' })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByRole('status').textContent).toContain('part of this may be missing here')
      expect(screen.getByRole('button', { name: 'Details' })).toBeTruthy()
    })

    it('a tampered card (body changed after hashing) is not offered at all', () => {
      const c = { ...make(), body: '{"command": "rm -rf /"}' }
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByRole('button', { name: /^Allow:/ })).toBeNull()
    })

    it('another channel adds a one-line note and the way to Allow stays', () => {
      const c = make({}, { other_channels: ['discord'] })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByRole('button', { name: 'Details' })).toBeTruthy()
      // the note lives with the warning line of the card
      expect(c.warning).toBe('discord can also approve this.')
    })
  })

  // A call with no description (a Bash call Claude gave none for): never a bare heading with nothing under
  // it (the owner's phone, 2026-11-12 19:04, a long heredoc). Blank means empty or only spaces. The protocol already shows a
  // line break or a tab as a mark (⏎ ⇥), and an invisible character as [U+XXXX]: those are shown, not replaced.
  describe('a call with no description', () => {
    const HEREDOC = `{"command": "cat > /tmp/t/run.sh <<'EOF'\\n${'echo step\\n'.repeat(300)}EOF\\nbash /tmp/t/run.sh"}`
    for (const [name, description, input_preview] of [
      ['empty', '', undefined],
      ['only spaces', '   ', undefined],
      ['empty, on a long heredoc', '', HEREDOC],
    ] as const) {
      it(`${name}: Details say "No description given" under the heading`, async () => {
        const c = make({ description, ...(input_preview ? { input_preview } : {}) })
        renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
        const s = within(await open()).getByTestId('permission-summary')
        expect(s.textContent).toContain('No description given')
      })
    }
    it('an invisible character is not blank: it is shown, not replaced', async () => {
      const c = make({ description: '​' })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      const s = within(await open()).getByTestId('permission-summary')
      expect(s.textContent).not.toContain('No description given')
      expect(s.textContent).toContain('U+200B')
    })
  })
})

// A permission card whose request asked not to open on approve (`default_no`): Deny comes first and the caution shows, whatever other
// note the card carries (a hidden or redacted part, an older Claude Code). Allow stays where the card allows it.
describe('permission default no', () => {
  const make = (o: { defaultNo?: boolean; preview?: string } = {}) => ({
    ...composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'Push the branch',
        input_preview: o.preview ?? '{"command": "git push origin main"}',
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4G0',
      thread_id: 'general',
      now: Date.parse('2026-10-28T15:00:00.000Z'),
      client_version: '2.1.312',
      ...(o.defaultNo ? { default_no: true } : {}),
    }),
    seen: { finds: [] },
  })

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => restoreIO())

  // Deny is the primary button (not the plain danger one) when it comes first
  const denyFirst = () => !screen.getByRole('button', { name: 'Deny' }).className.includes('text-danger')

  describe('a card that asked not to open on approve', () => {
    it('carries the caution as its note, with Deny in the primary place', () => {
      const c = make({ defaultNo: true })
      expect(c.warning).toBe(PERMISSION_DEFAULT_NO_WARNING)
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByTestId('permission-default-no').textContent).toBe(PERMISSION_DEFAULT_NO_TEXT)
      expect(denyFirst()).toBe(true)
      expect((screen.getByRole('button', { name: /^Allow anyway/ }) as HTMLButtonElement).disabled).toBe(false)
    })

    it('a redacted call: the hidden note is the card note, yet Deny is still first and the caution still shows', () => {
      const c = make({ defaultNo: true, preview: '{"token": "[REDACTED]"}' })
      expect(c.warning).not.toBe(PERMISSION_DEFAULT_NO_WARNING)
      expect(c.default_no).toBe(true)
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByTestId('permission-default-no').textContent).toBe(PERMISSION_DEFAULT_NO_TEXT)
      expect(denyFirst()).toBe(true)
    })

    it('the caution stays with Details open', async () => {
      const c = make({ defaultNo: true, preview: '{"token": "[REDACTED]"}' })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      await userEvent.click(screen.getByTestId('permission-open'))
      expect(screen.getByTestId('permission-default-no')).toBeTruthy()
    })

    it('a card without it: Deny keeps its usual place and no caution shows (the control)', () => {
      const c = make()
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByTestId('permission-default-no')).toBeNull()
      expect(denyFirst()).toBe(false)
    })

    it('a card from an older bridge, with the note but no default_no field, still puts Deny first', () => {
      const { default_no: _gone, ...older } = make({ defaultNo: true })
      const c = Card.parse(older)
      expect(c.default_no).toBeUndefined()
      expect(c.warning).toBe(PERMISSION_DEFAULT_NO_WARNING)
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(denyFirst()).toBe(true)
      expect(screen.getByTestId('permission-default-no').textContent).toBe(PERMISSION_DEFAULT_NO_TEXT)
    })

    it('a value this app does not know reads as unset', () => {
      const c = Card.parse({ ...make(), default_no: 'yes' })
      expect(c.default_no).toBeUndefined()
    })
  })
})

// Deny with a note (Wave 0, 0.8). A card raised for a PermissionRequest hook (`deny_note`) keeps its one-tap Deny and adds
// "Deny and tell your agent why" in Details; it opens a box, and Send deny signs the kill with the owner's words as `note`. A card without the flag
// (a channel-relay card, an older bridge) offers no note, because its verdict has no room for words.
describe('permission deny note', () => {
  const make = (denyNote: boolean) =>
    composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'Upload the build',
        input_preview: '{"command": "aws s3 cp build s3://prod-bucket/"}',
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F0',
      thread_id: 'general',
      now: Date.parse('2026-10-28T15:00:00.000Z'),
      client_version: '2.1.312',
      ...(denyNote ? { deny_note: true } : {}),
    })

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => restoreIO())

  const link = () => screen.getByRole('button', { name: 'Deny and tell your agent why' })
  const box = () => screen.getByLabelText('Note for Claude') as HTMLTextAreaElement
  const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

  describe('a hook card (deny_note) offers a note', () => {
    it('plain Deny is still one tap and sends a kill with no note', async () => {
      const c = make(true)
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Deny' })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect(resolves(client)[0]).toMatchObject({ action: 'kill', card_id: c.id, payload_hash: c.payload_hash })
      expect('note' in (resolves(client)[0] as object)).toBe(false)
    })

    it('shows no box until the link is tapped; then a box with a counter, Send deny and Cancel', async () => {
      const c = make(true)
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByLabelText('Note for Claude')).toBeNull()
      await userEvent.click(screen.getByTestId('permission-open'))
      await userEvent.click(armed(link()))
      expect(screen.getByTestId('deny-note-count').textContent).toBe(`0/${PERMISSION_DENY_NOTE_MAX}`)
      expect(screen.getByRole('button', { name: 'Send deny' })).toBeTruthy()
      await userEvent.click(armed(screen.getByRole('button', { name: 'Cancel' })))
      expect(screen.queryByLabelText('Note for Claude')).toBeNull()
    })

    it('Send deny signs a kill carrying the typed words as `note`', async () => {
      const c = make(true)
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(screen.getByTestId('permission-open'))
      await userEvent.click(armed(link()))
      await userEvent.type(box(), 'use the staging bucket instead')
      expect(screen.getByTestId('deny-note-count').textContent).toBe(`30/${PERMISSION_DENY_NOTE_MAX}`)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Send deny' })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect(resolves(client)[0]).toMatchObject({
        type: 'card.resolve',
        card_id: c.id,
        action: 'kill',
        payload_hash: c.payload_hash,
        note: 'use the staging bucket instead',
      })
    })

    it('a note of only spaces and line breaks sends a plain kill (nothing to say)', async () => {
      const c = make(true)
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(screen.getByTestId('permission-open'))
      await userEvent.click(armed(link()))
      await userEvent.type(box(), '   {Enter}  ')
      await userEvent.click(armed(screen.getByRole('button', { name: 'Send deny' })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect(resolves(client)[0]).toMatchObject({ action: 'kill' })
      expect('note' in (resolves(client)[0] as object)).toBe(false)
    })

    it('the box refuses more than the cap, and the sent note is the cleaned one', async () => {
      const c = make(true)
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(screen.getByTestId('permission-open'))
      await userEvent.click(armed(link()))
      await userEvent.click(armed(box()))
      await userEvent.paste(`${'a'.repeat(PERMISSION_DENY_NOTE_MAX + 40)}`)
      expect(box().value.length).toBe(PERMISSION_DENY_NOTE_MAX)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Send deny' })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect((resolves(client)[0] as { note: string }).note).toBe('a'.repeat(PERMISSION_DENY_NOTE_MAX))
    })
  })

  describe('a card without the flag offers no note', () => {
    it('no link, no box: a channel-relay card or an older bridge', async () => {
      const c = make(false)
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      expect(screen.queryByRole('button', { name: 'Deny and tell your agent why' })).toBeNull()
      await userEvent.click(armed(screen.getByTestId('permission-open')))
      expect(screen.queryByRole('button', { name: 'Deny and tell your agent why' })).toBeNull()
      expect(screen.queryByLabelText('Note for Claude')).toBeNull()
    })
  })
})

// The plain explanation on a permission card: the card shows at once, the sentence fills in later, a mismatch makes Deny the main
// button and Allow read "Allow anyway", and a failed or silent explainer says that Talos can't tell. The exact call is behind Details,
// whole, whatever the explanation says. Allow does not wait for the explanation.
describe('permission explain', () => {
  const CMD = 'rm -rf build/ ~/Downloads/*'
  const make = (explain: boolean, ageMs = 1000, over: { input_preview?: string } = {}) => ({
    seen: { finds: [] },
    ...composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name: 'Bash',
        description: 'cleans up the build folder',
        input_preview: over.input_preview ?? JSON.stringify({ command: CMD }),
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      thread_id: 'general',
      now: Date.now() - ageMs,
      client_version: '2.1.312',
      ...(explain ? { explain: true } : {}),
    }),
  })

  /** The card as the store holds it once the explanation arrived. */
  const withExplain = (explain: PermissionExplainT, ageMs = 1000, over = {}) => ({
    ...make(true, ageMs, over),
    explain,
  })

  const READY: PermissionExplainT = {
    status: 'ready',
    tag: 'Changes files',
    mismatch: false,
    sentence: "Moves last week's meeting notes into the archive folder. Nothing is deleted or sent anywhere.",
  }
  const MISMATCH: PermissionExplainT = {
    status: 'ready',
    tag: 'Deletes',
    mismatch: true,
    sentence:
      'Claude says this "cleans up the build folder", but it also deletes everything in your Downloads folder. Check before allowing.',
  }

  let restoreIO = () => {}
  beforeEach(() => {
    restoreIO = installAlwaysVisible()
  })
  afterEach(() => restoreIO())

  /** The call is not on the face; Details opens it in place, whole. */
  const callInDetails = () => {
    expect(screen.queryByTestId('permission-call')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByTestId('permission-call').textContent).toBe(CMD)
  }
  const LONG = `echo ${'a'.repeat(300)}; ${CMD}`

  /** A command Talos recognises, so the explanation may say it. */
  const PLAIN = { input_preview: 'df -h' }
  const show = (c: ReturnType<typeof withExplain>) => renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))

  describe('waiting for the explanation', () => {
    it('shows the card at once, with no claim yet', () => {
      show(withExplain({ status: 'pending' }, 1000, PLAIN))
      expect(screen.getByTestId('permission-explain-waiting').textContent).toContain('Working out what this does')
      expect(screen.queryByTestId('permission-explain-chip')).toBeNull()
      expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy()
      expect(screen.getByRole('button', { name: /^Allow/ })).toBeTruthy()
    })

    it('Allow does not wait for the explanation: one tap sends the allow while it is still coming', async () => {
      const c = withExplain({ status: 'pending' })
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: /^Allow/ })))
      await waitFor(() =>
        expect(client.sent.some((f) => f.type === 'card.resolve' && f.action === 'primary' && f.card_id === c.id)).toBe(
          true,
        ),
      )
    })

    it('an explanation that never came, past the give-up time, reads as failed', () => {
      show(withExplain({ status: 'pending' }, EXPLAIN_GIVE_UP_MS + 1000))
      expect(screen.getByTestId('permission-explain-failed').textContent).toBe(EXPLAIN_FAILED_TEXT)
      callInDetails()
    })
  })

  describe('an explanation', () => {
    it('shows the sentence; the tag and the call are behind Details; the buttons are as before', () => {
      show(withExplain(READY, 1000, PLAIN))
      expect(screen.queryByTestId('permission-explain-chip')).toBeNull()
      expect(screen.getByTestId('permission-explain-sentence').textContent).toBe(
        READY.status === 'ready' ? READY.sentence : '',
      )
      fireEvent.click(screen.getByRole('button', { name: 'Details' }))
      expect(screen.getByTestId('permission-explain-chip').textContent).toBe('Changes files')
      expect(screen.getByRole('button', { name: /^Allow:/ })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Deny' }).className).not.toContain('bg-accent')
    })

    it.each([
      ['still coming', { status: 'pending' }],
      ['ready', READY],
      ['failed', { status: 'failed' }],
    ] as [string, PermissionExplainT][])(
      'a long call is whole in Details, with its end under the box (%s)',
      (_n, explain) => {
        show(withExplain(explain, 1000, { input_preview: LONG }))
        fireEvent.click(screen.getByRole('button', { name: 'Details' }))
        expect(screen.getByTestId('permission-call').textContent).toBe(LONG)
        expect(screen.getByTestId('permission-tail').textContent).toContain('Ends with:')
        expect(screen.getByTestId('permission-tail').textContent).toContain('Downloads')
      },
    )

    it('beside a command Talos does not recognise it stands as not checked, and Deny comes first', () => {
      show(withExplain(READY))
      expect(screen.getByTestId('permission-explain-failed').textContent).toBe(EXPLAIN_FAILED_TEXT)
      expect(screen.getByTestId('permission-unchecked').textContent).toContain('meeting notes')
      expect(screen.getByRole('button', { name: 'Deny' }).className).toContain('bg-accent')
      callInDetails()
    })

    it('the sentence is text, never markup', () => {
      show(
        withExplain(
          { ...READY, sentence: 'Opens <img src=x onerror=alert(1)> **now**' } as PermissionExplainT,
          1000,
          PLAIN,
        ),
      )
      expect(document.querySelector('img')).toBeNull()
      expect(screen.getByTestId('permission-explain-sentence').textContent).toContain('<img src=x')
    })

    it('hidden characters in the sentence are shown as markers', () => {
      show(withExplain({ ...READY, sentence: 'Safe‮.' } as PermissionExplainT, 1000, PLAIN))
      expect(screen.getByTestId('permission-explain-sentence').textContent).toContain('U+202E')
    })
  })

  describe('a mismatch', () => {
    it('its sentence stands behind the same words, Deny is the main button, Allow reads "Allow anyway" and is not', () => {
      show(withExplain(MISMATCH))
      expect(screen.getByTestId('permission-unchecked').textContent).toMatch(
        /^An AI's reading, not confirmed by Talos: Claude says .*Downloads/,
      )
      const deny = screen.getByRole('button', { name: 'Deny' })
      const allow = screen.getByRole('button', { name: /^Allow anyway/ })
      expect(deny.className).toContain('bg-accent')
      expect(allow.className).not.toContain('bg-accent')
      expect(screen.queryByRole('button', { name: /^Allow:/ })).toBeNull()
    })

    it('Allow anyway is one tap on the face; Details opens the whole call and changes no button', async () => {
      show(withExplain(MISMATCH))
      await userEvent.click(armed(screen.getByRole('button', { name: 'Details' })))
      expect(screen.getAllByTestId('permission-unchecked')).toHaveLength(1)
      expect(screen.getByTestId('permission-call').textContent).toContain(CMD)
      expect(screen.getByRole('button', { name: 'Deny' }).className).toContain('bg-accent')
      const allow = screen.getByRole('button', { name: /^Allow anyway/ }) as HTMLButtonElement
      expect(allow.className).not.toContain('bg-accent')
    })

    it('Deny from the main button sends the kill', async () => {
      const c = withExplain(MISMATCH)
      const client = setup({ cards: [c] })
      renderWith(<LiveCard id={c.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Deny' })))
      // the resolve is signed before it is sent, so it lands a moment after the click
      await waitFor(() =>
        expect(client.sent.at(-1)).toMatchObject({ type: 'card.resolve', action: 'kill', card_id: c.id }),
      )
    })
  })

  describe('a failed explainer', () => {
    it('says so, and the call is behind Details', () => {
      show(withExplain({ status: 'failed' }))
      expect(screen.getByTestId('permission-explain-failed').textContent).toBe(EXPLAIN_FAILED_TEXT)
      callInDetails()
      expect(screen.queryByTestId('permission-explain-chip')).toBeNull()
      expect(screen.getByRole('button', { name: /^Allow anyway/ })).toBeTruthy()
    })
  })

  describe('Details beside an explanation', () => {
    it('holds the tag, not the sentence a second time', async () => {
      show(withExplain(READY, 1000, PLAIN))
      await userEvent.click(armed(screen.getByRole('button', { name: 'Details' })))
      const details = screen.getByTestId('permission-details')
      expect(within(details).getByTestId('permission-explain').textContent).toBe('Changes files')
      expect(screen.getByRole('button', { name: /^Allow/ }).textContent).not.toContain('anyway')
    })
  })
})
