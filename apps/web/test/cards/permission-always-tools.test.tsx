// "Always allow" on a permission card's tool rule (always-allow-tools.ts). A card that carries Claude Code's offer AND the scope the
// bridge proved (`session_allow.always_scope`) shows a fourth button, in plain words with the scope by its name, only when the bridge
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
      input_preview: '{"command": "git status"}',
    },
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F2',
    thread_id: 'general',
    now: Date.parse('2026-10-28T15:00:00.000Z'),
    client_version: '2.1.312',
    deny_note: true,
    session_allow: { rules },
  })
  // as the bridge hands it over: beside the card, outside its binding
  return { ...c, session_allow: { rules, ...(always_scope === undefined ? {} : { always_scope }) } } as CardT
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
const always = () => screen.queryByRole('button', { name: /^Always allow:/ })
const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

describe('the Always allow button on a permission card', () => {
  it('says the rule and the thread by name, in plain words', () => {
    const c = make('general')
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()?.textContent).toBe('Always allow: run `git status` in General')
    // the other choices are still there
    expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /for the rest of this session/ })).toBeTruthy()
  })

  it('names the main agent for the main scope', () => {
    const c = make('main')
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()?.textContent).toBe('Always allow: run `git status` in the main agent')
  })

  it('a prefix rule is said as "any command starting with", and carries no warning when it is narrow', () => {
    const c = make('main', [{ tool: 'Bash', content: 'git push:*' }])
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()?.textContent).toBe('Always allow: run any command starting with `git push` in the main agent')
    expect(screen.queryByTestId('always-warning')).toBeNull()
    expect(always()?.hasAttribute('data-card-always-broad')).toBe(false)
  })

  it.each([
    ['python:*', 'Always allow lets the agent run ANY Python command'],
    ['node -e:*', 'Always allow lets the agent run ANY JavaScript command'],
    ['bash:*', 'Always allow lets the agent run ANY shell command'],
    ['sudo:*', 'Always allow lets the agent run ANY command, because `sudo` runs whatever follows it'],
  ])(
    'a broad rule (%s) says so on the button itself, in a look the session button does not have',
    (content, warning) => {
      const c = make('main', [{ tool: 'Bash', content }])
      renderWith(<LiveCard id={c.id} />, withFeature(c))
      const b = always() as HTMLElement
      expect(within(b).getByTestId('always-warning').textContent).toBe(warning)
      expect(b.textContent).toContain(warning)
      expect(b.hasAttribute('data-card-always-broad')).toBe(true)
      expect(b.className).toMatch(/border-warn/)
      const session = screen.getByRole('button', { name: /for the rest of this session/ })
      expect(session.className).not.toMatch(/border-2/)
      expect(session.hasAttribute('data-card-always')).toBe(false)
    },
  )

  it('a ** path rule at the home folder says it reads or changes ANY file there', () => {
    const c = make('main', [{ tool: 'Edit', content: '~/**' }], 'Edit')
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(within(always() as HTMLElement).getByTestId('always-warning').textContent).toBe(
      'Always allow lets the agent change ANY file in your home folder',
    )
  })

  it('every Always allow button has a lasting-grant look, narrow or not', () => {
    const c = make('main')
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()?.className).toMatch(/border-accent/)
  })

  it('names another tool by what it is for', () => {
    const c = make('main', [{ tool: 'Read', content: '/a/b.txt' }], 'Read')
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()?.textContent).toBe('Always allow: use Read on `/a/b.txt` in the main agent')
  })

  it('is not there when the rule is for another tool than the call', () => {
    const c = make('main', [{ tool: 'Write', content: '/a/b.txt' }])
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()).toBeNull()
  })

  it('is not there without the bridge saying it keeps them (an older bridge would ignore the tap)', () => {
    const c = make('general')
    renderWith(<LiveCard id={c.id} />, withFeature(c, false))
    expect(always()).toBeNull()
    expect(screen.getByRole('button', { name: /for the rest of this session/ })).toBeTruthy()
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
    await userEvent.click(armed(screen.getByRole('button', { name: 'Allow' })))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
    expect(resolves(client)[0]).not.toHaveProperty('always')
    expect(resolves(client)[0]).not.toHaveProperty('always_hash')
    const d = make('general')
    const other = withFeature(d)
    renderWith(<LiveCard id={d.id} />, other)
    await userEvent.click(
      armed(screen.getAllByRole('button', { name: /for the rest of this session/ }).at(-1) as HTMLElement),
    )
    await waitFor(() => expect(resolves(other)).toHaveLength(1))
    expect(resolves(other)[0]).toMatchObject({ session: true })
    expect(resolves(other)[0]).not.toHaveProperty('always')
  })

  it('the full-screen sheet offers it too, and signs the same way', async () => {
    const c = make('general')
    const client = withFeature(c)
    renderWith(<LiveCard id={c.id} />, client)
    await userEvent.click(armed(screen.getByTestId('permission-open')))
    const sheet = screen.getByTestId('approval-sheet')
    await userEvent.click(armed(within(sheet).getByRole('button', { name: /^Always allow:/ })))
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
