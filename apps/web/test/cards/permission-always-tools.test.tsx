// "Always allow" on a permission card's tool rule (always-allow-tools.ts). A card that carries Claude Code's offer AND the scope the
// bridge proved (`session_allow.always_scope`) shows Always Allow, with what it covers in plain words under it, only when the bridge
// says it keeps such rules. One tap signs the session allow plus `always` and the hash of the rules and the scope the words named.

import {
  ALWAYS_ALLOW_TOOLS_FEATURE,
  alwaysToolHash,
  type CardT,
  composePermissionCard,
  sessionRulesHash,
} from '@talos-app/protocol'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const RULES = [{ tool: 'Bash', content: 'git status' }]

const make = (always_scope: unknown, rules: unknown = RULES, tool = 'Bash'): CardT => {
  const c = composePermissionCard({
    request: {
      request_id: 'abcde',
      tool_name: tool,
      description: 'See what changed',
      input_preview: tool === 'Bash' ? '{"command": "git status"}' : '{"file_path":"/home/alex/b.txt"}',
    },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F2',
    thread_id: 'general',
    now: Date.parse('2026-10-28T15:00:00.000Z'),
    client_version: '2.1.312',
    deny_note: true,
    session_allow: { rules },
  })
  // as the bridge hands it over: beside the card, outside its binding
  return {
    ...c,
    session_allow: { rules, ...(always_scope === undefined ? {} : { always_scope }) },
    seen: { finds: [] },
    explain: { status: 'ready', tag: 'Reads files', sentence: 'Shows what changed.', mismatch: false },
  } as CardT
}

let restoreIO = () => {}
beforeEach(() => {
  restoreIO = installAlwaysVisible()
})
afterEach(() => restoreIO())

const withFeature = (c: CardT, on = true) => {
  const client = setup({ cards: [c] })
  if (on)
    client.store.setState((s) => ({
      ...s,
      presence: { ...s.presence, features: [...(s.presence.features ?? []), ALWAYS_ALLOW_TOOLS_FEATURE] },
    }))
  return client
}
const always = () => screen.queryByRole('button', { name: 'Always Allow' })
const covers = () => screen.getByTestId('card-always-covers')
const details = () => userEvent.click(screen.getByTestId('permission-open'))
const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

describe('the Always allow button on a permission card', () => {
  it('says the rule and the thread by name, in plain words', async () => {
    const c = make('general')
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(covers().textContent).toBe('Always Allow says yes to this exact command from now on, in General.')
    expect(always()?.getAttribute('aria-describedby')).toBe(covers().id)
    // the other choices are still there
    expect(screen.getByRole('button', { name: /^Allow:/ })).toBeTruthy()
    await details()
    expect(screen.getByRole('button', { name: /until your agent restarts/ })).toBeTruthy()
  })

  it('a narrow prefix rule carries no warning', () => {
    const c = make('main', [{ tool: 'Bash', content: 'git push:*' }])
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(covers().textContent).toContain('similar commands from now on, even bigger ones')
    expect(screen.queryByTestId('always-warning')).toBeNull()
    expect(always()?.hasAttribute('data-card-always-broad')).toBe(false)
  })

  it.each(['python:*', 'node -e:*', 'bash:*', 'sudo:*'])(
    'a broad rule (%s) says so under the buttons and marks its own, in a look the session button does not have',
    async (content) => {
      const c = make('main', [{ tool: 'Bash', content }])
      renderWith(<LiveCard id={c.id} />, withFeature(c))
      const b = always() as HTMLElement
      expect(within(covers()).getByTestId('always-warning').textContent).toContain('far more than this one request')
      expect(b.hasAttribute('data-card-always-broad')).toBe(true)
      expect(b.className).toMatch(/border-warn/)
      await details()
      const session = screen.getByRole('button', { name: /until your agent restarts/ })
      expect(session.className).not.toMatch(/border-2/)
      expect(session.hasAttribute('data-card-always')).toBe(false)
    },
  )

  it('a rule for a file says that it covers other text too', () => {
    const c = make('main', [{ tool: 'Read', content: '/a/b.txt' }], 'Read')
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(covers().textContent).toContain('similar requests from now on, even bigger ones')
  })

  it('is not there when the rule is for another tool than the call', () => {
    const c = make('main', [{ tool: 'Write', content: '/a/b.txt' }])
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()).toBeNull()
  })

  it('is not there without the bridge saying it keeps them (an older bridge would ignore the tap)', async () => {
    const c = make('general')
    renderWith(<LiveCard id={c.id} />, withFeature(c, false))
    expect(always()).toBeNull()
    await details()
    expect(screen.getByRole('button', { name: /until your agent restarts/ })).toBeTruthy()
  })

  it.each([
    ['no scope on the card (the bridge could not keep it)', undefined],
    ['a scope that is not a thread id or main', 'All Threads'],
    ['a scope that is not text', 7],
  ])('is not there with %s', (_why, scope) => {
    const c = make(scope)
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()).toBeNull()
  })

  it('tapping it signs the session allow, always, and the hash of the rules AND the scope', async () => {
    const c = make('general')
    const client = withFeature(c)
    renderWith(<LiveCard id={c.id} />, client)
    await userEvent.click(armed(always() as HTMLElement))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
    expect(resolves(client)[0]).toMatchObject({
      type: 'card.resolve',
      card_id: c.id,
      action: 'primary',
      payload_hash: c.payload_hash,
      session: true,
      session_hash: sessionRulesHash(RULES),
      always: true,
      always_hash: alwaysToolHash(RULES, 'general'),
    })
  })

  it('the hash names the scope the button showed: a relay that moved the scope is caught by the bridge, not hidden', async () => {
    const c = make('main')
    const client = withFeature(c)
    renderWith(<LiveCard id={c.id} />, client)
    await userEvent.click(armed(always() as HTMLElement))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
    const sent = resolves(client)[0] as { always_hash: string }
    expect(sent.always_hash).toBe(alwaysToolHash(RULES, 'main'))
    expect(sent.always_hash).not.toBe(alwaysToolHash(RULES, 'general'))
  })

  it('plain Allow and the session button send no always', async () => {
    const c = make('general')
    const client = withFeature(c)
    renderWith(<LiveCard id={c.id} />, client)
    await userEvent.click(armed(screen.getByRole('button', { name: /^Allow:/ })))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
    expect(resolves(client)[0]).not.toHaveProperty('always')
    expect(resolves(client)[0]).not.toHaveProperty('always_hash')
    const d = make('general')
    const other = withFeature(d)
    renderWith(<LiveCard id={d.id} />, other)
    for (const b of screen.getAllByTestId('permission-open')) await userEvent.click(b)
    await userEvent.click(
      armed(screen.getAllByRole('button', { name: /until your agent restarts/ }).at(-1) as HTMLElement),
    )
    await waitFor(() => expect(resolves(other)).toHaveLength(1))
    expect(resolves(other)[0]).toMatchObject({ session: true })
    expect(resolves(other)[0]).not.toHaveProperty('always')
  })

  it('with Details open it is the same button, and signs the same way', async () => {
    const c = make('general')
    const client = withFeature(c)
    renderWith(<LiveCard id={c.id} />, client)
    await userEvent.click(armed(screen.getByTestId('permission-open')))
    await userEvent.click(armed(always() as HTMLElement))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
    expect(resolves(client)[0]).toMatchObject({ always: true, always_hash: alwaysToolHash(RULES, 'general') })
  })

  it('a card the explainer calls a mismatch has no Always allow', () => {
    const c = {
      ...make('general'),
      explain: { status: 'ready', tag: 'Deletes', sentence: 'It deletes more.', mismatch: true },
    } as CardT
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()).toBeNull()
  })
})
