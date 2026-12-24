// WP-C1 (docs/CLAUDE-CODE.md C3.2): the permission card. Allow is one tap on the card's face (owner, 2026-11-21); the whole call is
// behind Details, never cut by the app, with the agent's own words after it, in quotes; a card that does not show all of its
// call keeps Allow with a note saying what is missing (only a repeated id has none).

import { composePermissionCard } from '@talos-app/protocol'
import { permissionFixtures } from '@talos-app/testkit'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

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
    expect(within(await open()).getByTestId('permission-call').className).toContain('max-h-80')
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
      const c = make(fx.params, { card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E1', ...(fx.repeated ? { repeated: true } : {}) })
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
      expect(s.textContent).toBe('What your agent says about itNo description given')
    })
    it(`${name}: a card without Allow says it too`, async () => {
      const c = make({ description, ...(input_preview ? { input_preview } : {}) }, { repeated: true })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(within(await open()).getByTestId('permission-summary').textContent).toBe(
        'What your agent says about itNo description given',
      )
    })
  }
  it('line breaks and tabs are not blank: their marks are shown, not replaced', async () => {
    const c = make({ description: '\n\t \n' })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    const s = within(await open()).getByTestId('permission-summary')
    expect(s.textContent).toBe('What your agent says about it\u201c\u23ce\u21e5 \u23ce\u201d')
  })
  it('an invisible character is not blank: it is shown, not replaced', async () => {
    const c = make({ description: '​' })
    renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
    const s = within(await open()).getByTestId('permission-summary')
    expect(s.textContent).not.toContain('No description given')
    expect(s.textContent).toContain('U+200B')
  })
})
