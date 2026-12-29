import {
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  alwaysToolHash,
  bindingFrom,
  type CardT,
  CLI_FIELD_KEY,
  composePermissionCard,
  type PermissionRequestT,
  payloadHash,
  sessionRulesHash,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { faceWords, type TalosToolWords, talosToolWords } from '@talos-app/protocol/talos-tool-words'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

describe('always allow', () => {
  const withFeature = (client: ReturnType<typeof setup>) =>
    client.store.setState((s) => ({
      presence: { ...s.presence, features: [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_2_FEATURE] },
    }))
  const resolves = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'card.resolve')

  const KIND_CARDS = {
    purchase: { primary_label: 'Buy', kill_label: 'Deny' },
    generic: { primary_label: 'Approve', kill_label: 'Deny' },
    schedule: { primary_label: 'Save schedule', kill_label: 'Deny' },
    config: { primary_label: 'Apply', kill_label: 'Keep settings' },
  }

  // what a config card binds: the changes it shows (an ordinary setting here)
  const configPayload = (path: string, o: unknown, n: unknown) => ({
    v: 1,
    base_rev: 1,
    reason: 'because',
    changes: [{ path, old: o, new: n }],
  })
  const cardOf = (kind: keyof typeof KIND_CARDS, over: Record<string, unknown>) =>
    makeCard({ kind, ...KIND_CARDS[kind], ...over })

  it('a schedule card minted low by trust mode but high by its own measure never offers it', () => {
    const client = setup({ cards: [cardOf('schedule', { risk: 'low', payload: { own_risk: 'high' } })] })
    withFeature(client)
    renderWith(<LiveCard id={client.store.getState().cards[0]?.id as string} />, client)
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull()
  })

  const absent = (card: ReturnType<typeof makeCard>, verb: string) => {
    const client = setup({ cards: [card] })
    withFeature(client)
    renderWith(<LiveCard id={card.id} />, client)
    expect(screen.getByRole('button', { name: verb })).toBeTruthy() // still one tap to approve
    expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull()
  }

  it('a card that carries talos-app commands never offers it (the bridge refuses it from a notification)', () => {
    absent(
      cardOf('generic', {
        fields: [{ key: CLI_FIELD_KEY, label: 'Commands', value: 'talos-app trust off', editable: false }],
        allow_edit: false,
      }),
      'Approve',
    )
  })

  it.each([
    ['memory enabled', 'memory_browser', false, true],
    ['shorter attachment retention', 'media_keep_days', 60, 30],
    ['always_allow itself', 'always_allow', [], ['email']],
    ['a thread field (its own session)', 'threads.trip.session', 'shared', 'dedicated'],
    ['a path nothing knows', 'permission_relay', false, true],
  ])('a settings card for %s never offers it', (_n, path, o, n) => {
    absent(cardOf('config', { payload: configPayload(path, o, n) }), 'Apply')
  })

  it('a settings card whose changes cannot be read never offers it', () => {
    absent(cardOf('config', { payload: { v: 1, changes: 'not a list' } }), 'Apply')
  })

  it('a settings card with one ordinary and one trust change never offers it', () => {
    const p = configPayload('agent.name', 'Talos', 'Hal')
    p.changes.push({ path: 'settings_lock', old: false, new: true })
    absent(cardOf('config', { payload: p }), 'Apply')
  })

  it('the tap sends one signed card.resolve: primary, always: true, the rendered hash', async () => {
    const card = makeCard({ risk: 'high', kind: 'purchase', ...KIND_CARDS.purchase })
    const client = setup({ cards: [card] })
    withFeature(client)
    renderWith(<LiveCard id={card.id} />, client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Always allow purchases' })))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
    const frame = resolves(client)[0] as Record<string, unknown>
    expect(frame).toMatchObject({
      type: 'card.resolve',
      card_id: card.id,
      action: 'primary',
      always: true,
      payload_hash: payloadHash(bindingFrom(card)),
    })
    expect(frame).not.toHaveProperty('stepup_token')
    expect(await verifyOwnerFrame(frame, await client.publicJwk())).toBe(true)
    await waitFor(() => expect(screen.getByTestId('collapse-line').textContent).toMatch(/^✓/))
  })

  it('the plain verb still sends primary without always', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    withFeature(client)
    renderWith(<LiveCard id={card.id} />, client)
    await userEvent.click(armed(screen.getByRole('button', { name: 'Send' })))
    await waitFor(() => expect(resolves(client)).toHaveLength(1))
    expect(resolves(client)[0]).toMatchObject({ action: 'primary' })
    expect(resolves(client)[0]).not.toHaveProperty('always')
  })
})

// "Always allow" on a permission card's tool rule (always-allow-tools.ts). A card that carries Claude Code's offer AND the scope the
// bridge proved (`session_allow.always_scope`) shows Always Allow, with what it covers in plain words under it, only when the bridge
// says it keeps such rules. One tap signs the session allow plus `always` and the hash of the rules and the scope the words named.
describe('permission always tools', () => {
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
  const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

  it('requires a bridge that can keep the rule', () => {
    const card = make('general')
    renderWith(<LiveCard id={card.id} />, withFeature(card, false))
    expect(always()).toBeNull()
  })
  it('is not there when the rule is for another tool than the call', () => {
    const c = make('main', [{ tool: 'Write', content: '/a/b.txt' }])
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()).toBeNull()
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

  it('a card the explainer calls a mismatch has no Always allow', () => {
    const c = {
      ...make('general'),
      explain: { status: 'ready', tag: 'Deletes', sentence: 'It deletes more.', mismatch: true },
    } as CardT
    renderWith(<LiveCard id={c.id} />, withFeature(c))
    expect(always()).toBeNull()
  })
})

// Permission cards for Talos's own tools (#1782): plain title and summary, never the tool id or raw JSON as the face of the card.
describe('talos tool permission', () => {
  let restore = () => {}
  beforeEach(() => {
    restore = installAlwaysVisible()
  })
  afterEach(() => restore())

  const req = (tool_name: string, input_preview: string): PermissionRequestT => ({
    request_id: 'abcde',
    tool_name,
    description: 'x',
    input_preview,
  })
  const words = (tool: string, input: unknown) => talosToolWords(req(`mcp__talos-app__${tool}`, JSON.stringify(input)))
  const propose = { thread_id: 'general', reason: 'You asked', changes: [{ path: 'theme', value: 'dark' }] }

  it.each([
    ['an unknown tool', 'mcp__talos-app__brand_new_tool'],
    ['a spoofed name with a double underscore', 'mcp__talos-app__x__y'],
    ['a name that starts with an underscore', 'mcp__talos-app___config_propose'],
    ['a look-alike of a real tool', 'mcp__talos-app__config_propose_x'],
    ['another server', 'mcp__other__config_propose'],
  ])('%s falls back to the raw card', (_n, tool) => {
    expect(talosToolWords(req(tool, '{}'))).toBeUndefined()
  })

  it('fails closed: anything not shown whole falls back to the raw card', () => {
    const cp = 'mcp__talos-app__config_propose'
    const one = (value: unknown, extra: object = {}) =>
      req(cp, JSON.stringify({ ...propose, changes: [{ path: 'theme', value }], ...extra }))
    expect(talosToolWords(req(cp, 'nope'))).toBeUndefined() // bad JSON
    expect(talosToolWords(req(cp, '[1]'))).toBeUndefined() // not an object
    expect(talosToolWords(req(cp, '{"changes":[]}'))).toBeUndefined() // no rows
    expect(talosToolWords(req(cp, '{"changes":[{"path":3,"value":1}]}'))).toBeUndefined() // an invalid row
    expect(talosToolWords(one('x'.repeat(61)))).toBeUndefined() // overlong value (would be clipped)
    expect(talosToolWords(one('dark', { surprise: 1 }))).toBeUndefined() // a field the words do not show
    const nine = Object.fromEntries([...Array(9).keys()].map((n) => [`k${n}`, n]))
    expect(talosToolWords(req('mcp__talos-app__wake_me', JSON.stringify(nine)))).toBeUndefined() // 9 fields
    expect(talosToolWords(req('mcp__talos-app__wake_me', 'nope'))).toBeUndefined()
    // hidden reasons (a redacted part): raw
    expect(talosToolWords(req(cp, JSON.stringify({ ...propose, reason: '[REDACTED]' })))).toBeUndefined()
  })

  it('marks a newline and U+2028 in a value, in the title and the lines', () => {
    const w = words('config_propose', { ...propose, changes: [{ path: 'topic', value: 'a\nb\u2028c' }] })
    expect(w?.title).not.toMatch(/[\n\u2028]/)
    expect(w?.title).toContain('⏎')
    expect(w?.lines.join('')).not.toMatch(/[\n\u2028]/)
    expect(w?.lines[0]).toContain('⏎')
  })

  it('an arrow in a text is a word of it; only a change of a setting reads as one', () => {
    const face = (tool: string, input: unknown) => faceWords(words(tool, input) as TalosToolWords)
    const sent = face('reply', { text: 'Rename A \u2192 B' })
    expect(sent).toMatchObject({ lines: ['Message: \u201cRename A \u2192 B\u201d'], unsure: false })
    const changes = ['A \u2192 B', 'C'].map((value) => ({ path: 'agent.name', value }))
    expect(face('config_propose', { changes, reason: 'D \u2192 E' }).lines).toEqual([
      expect.stringMatching(/: \u201cA \u2192 B\u201d$/),
      expect.stringMatching(/: \u201cC\u201d$/),
      "Why, in your agent's words: \u201cD \u2192 E\u201d",
    ])
  })

  // R1-2: a repeated key hides the first value from JSON.parse
  it('a repeated key at any depth falls back to the raw card', () => {
    const w = (preview: string) => talosToolWords(req('mcp__talos-app__wake_me', preview))
    expect(w('{"text":"rm -rf ~","text":"ls"}')).toBeUndefined()
    expect(w('{"a":{"b":1,"b":2}}')).toBeUndefined()
    expect(w('{"a":[{"b":1,"b":2}]}')).toBeUndefined()
    expect(w('{"text": "ls", "other": {"text": "x"}}')?.lines).toEqual(['text: "ls"', 'other: {"text":"x"}'])
    const cp = '{"thread_id":"g","reason":"r","reason":"r2","changes":[{"path":"theme","value":"dark"}]}'
    expect(talosToolWords(req('mcp__talos-app__config_propose', cp))).toBeUndefined()
  })
})
