import {
  AGENT_SETTING_PATHS,
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type ALWAYS_KINDS,
  alwaysToolHash,
  bindingFrom,
  type CardT,
  CLI_FIELD_KEY,
  composePermissionCard,
  describeValue,
  labelOfPath,
  type PermissionRequestT,
  payloadHash,
  sessionRulesHash,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ALWAYS_ALLOW_LABEL, errorCopy, OPEN_IN_APP_COPY } from '../../src/features/cards/CardView.tsx'
import { faceWords, talosToolWords } from '../../src/features/cards/talosToolWords.ts'
import { TalosClientError } from '../../src/lib/client.ts'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

// "Always allow" on a card (always-allow.ts, owner rulings 2026-11-14 and 2026-11-21): a live ACTION card (a send kind, generic,
// schedule, undo, or a settings card that touches only ordinary settings), from a bridge that says ALWAYS_ALLOW_FEATURE, has a
// button that approves this card and allows its kind from now on. The tap is one signed card.resolve with action 'primary' and
// always: true. A question card, a permission card, a card a notification cannot approve, a trust-key or high settings card, or
// an older bridge, gets the card as before.
describe('always allow', () => {
  // `on`: the bridge reads always-allow/1 and /2 (this build); `v1Only`: an older bridge that says /1 alone
  const withFeature = (client: ReturnType<typeof setup>, on: boolean, v1Only = false) =>
    client.store.setState((s) => {
      const rest = (s.presence.features ?? []).filter((f) => f !== ALWAYS_ALLOW_FEATURE && f !== ALWAYS_ALLOW_2_FEATURE)
      const add = !on ? [] : v1Only ? [ALWAYS_ALLOW_FEATURE] : [ALWAYS_ALLOW_FEATURE, ALWAYS_ALLOW_2_FEATURE]
      return { ...s, presence: { ...s.presence, features: [...rest, ...add] } }
    })
  const resolves = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'card.resolve')

  const KIND_CARDS: Record<(typeof ALWAYS_KINDS)[number], { primary_label: string; kill_label: string }> = {
    email: { primary_label: 'Send', kill_label: 'Kill draft' },
    message: { primary_label: 'Send', kill_label: 'Deny' },
    deploy: { primary_label: 'Deploy', kill_label: 'Deny' },
    push: { primary_label: 'Push', kill_label: 'Deny' },
    publish: { primary_label: 'Publish', kill_label: 'Deny' },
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
  // a card of each kind as the bridge makes it, so the table below needs no special case
  const cardOf = (kind: (typeof ALWAYS_KINDS)[number], over: Record<string, unknown> = {}) =>
    makeCard({
      kind,
      ...KIND_CARDS[kind],
      ...(kind === 'config' ? { payload: configPayload('agent.name', 'Talos', 'Hal') } : {}),
      ...(kind === 'schedule' ? { payload: { own_risk: 'low' } } : {}),
      ...over,
    })

  describe('Always allow on a card', () => {
    it.each(['email', 'schedule', 'config'] as const)(
      'a %s card with the feature shows its verb, Always allow and the kill button',
      (kind) => {
        const card = cardOf(kind)
        const client = setup({ cards: [card] })
        withFeature(client, true)
        renderWith(<LiveCard id={card.id} />, client)
        expect(screen.getByRole('button', { name: KIND_CARDS[kind].primary_label })).toBeTruthy()
        expect(screen.getByRole('button', { name: ALWAYS_ALLOW_LABEL[kind] })).toBeTruthy()
        expect(screen.getByRole('button', { name: KIND_CARDS[kind].kill_label })).toBeTruthy()
      },
    )

    it('without the feature (an older bridge) a send card is unchanged: no Always allow', () => {
      const card = makeCard()
      const client = setup({ cards: [card] })
      withFeature(client, false)
      renderWith(<LiveCard id={card.id} />, client)
      expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull()
    })

    it.each(['email', 'schedule', 'config'] as const)(
      'a bridge that says only always-allow/1: the send kinds still offer it, the newer kinds do not (%s)',
      (kind) => {
        const card = cardOf(kind)
        const client = setup({ cards: [card] })
        withFeature(client, true, true)
        renderWith(<LiveCard id={card.id} />, client)
        expect(screen.getByRole('button', { name: KIND_CARDS[kind].primary_label })).toBeTruthy()
        const sendKind = ['email', 'message', 'deploy', 'publish', 'purchase', 'push'].includes(kind)
        expect(screen.queryByRole('button', { name: ALWAYS_ALLOW_LABEL[kind] }) !== null).toBe(sendKind)
      },
    )

    it('a high-risk schedule card never offers it (it holds full permissions, headless runs, more tools or memory)', () => {
      const client = setup({ cards: [cardOf('schedule', { risk: 'high' })] })
      withFeature(client, true)
      renderWith(<LiveCard id={client.store.getState().cards[0]?.id as string} />, client)
      expect(screen.getByRole('button', { name: 'Save schedule' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull()
    })

    it('a schedule card minted low by trust mode but high by its own measure never offers it', () => {
      const client = setup({ cards: [cardOf('schedule', { risk: 'low', payload: { own_risk: 'high' } })] })
      withFeature(client, true)
      renderWith(<LiveCard id={client.store.getState().cards[0]?.id as string} />, client)
      expect(screen.getByRole('button', { name: 'Save schedule' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull()
    })

    it.each([
      ['memory turned on', 'memory_browser', false, true],
      ['attachments kept for fewer days', 'media_keep_days', 60, 30],
      ['quiet hours set (a row the value makes high)', 'quiet_window', null, { start: '22:00', end: '07:00' }],
    ])('a settings card for %s never offers it', (_n, path, o, n) => {
      absent(cardOf('config', { payload: configPayload(path, o, n) }), 'Apply')
    })

    const absent = (card: ReturnType<typeof makeCard>, verb: string) => {
      const client = setup({ cards: [card] })
      withFeature(client, true)
      renderWith(<LiveCard id={card.id} />, client)
      expect(screen.getByRole('button', { name: verb })).toBeTruthy() // still one tap to approve
      expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull()
    }

    it('a decision card never offers it, even with the feature (it keeps its content on the card)', () => {
      absent(makeCard({ kind: 'decision', primary_label: 'Approve' }), 'Approve')
    })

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
      ['always_allow itself', 'always_allow', [], ['email']],
      ['a thread field (its own session)', 'threads.trip.session', 'shared', 'dedicated'],
      ['a path nothing knows', 'permission_relay', false, true],
    ])('a settings card for %s never offers it', (_n, path, o, n) => {
      absent(cardOf('config', { payload: configPayload(path, o, n) }), 'Apply')
    })

    it('a settings card whose changes cannot be read never offers it', () => {
      absent(cardOf('config', { payload: { v: 1, changes: 'not a list' } }), 'Apply')
    })
    it('a settings card with no payload at all never offers it', () => {
      absent(makeCard({ kind: 'config', primary_label: 'Apply' }), 'Apply')
    })
    it('a high-risk settings card never offers it, whatever it changes', () => {
      absent(cardOf('config', { risk: 'high' }), 'Apply')
    })

    it('a settings card with one ordinary and one trust change never offers it', () => {
      const p = configPayload('agent.name', 'Talos', 'Hal')
      p.changes.push({ path: 'settings_lock', old: false, new: true })
      absent(cardOf('config', { payload: p }), 'Apply')
    })

    it('the tap sends one signed card.resolve: primary, always: true, the rendered hash', async () => {
      const card = makeCard({ risk: 'high', kind: 'purchase', ...KIND_CARDS.purchase })
      const client = setup({ cards: [card] })
      withFeature(client, true)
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
      withFeature(client, true)
      renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Send' })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect(resolves(client)[0]).toMatchObject({ action: 'primary' })
      expect(resolves(client)[0]).not.toHaveProperty('always')
    })

    it('the kill button still kills, with no always', async () => {
      const card = makeCard({ kind: 'deploy', ...KIND_CARDS.deploy })
      const client = setup({ cards: [card] })
      withFeature(client, true)
      renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Deny' })))
      await waitFor(() => expect(resolves(client)).toHaveLength(1))
      expect(resolves(client)[0]).toMatchObject({ action: 'kill' })
      expect(resolves(client)[0]).not.toHaveProperty('always')
    })

    it('an expired card sends nothing from Always allow either', async () => {
      const card = makeCard({ expires_at: '2020-01-01T00:00:00.000Z' })
      const client = setup({ cards: [card] })
      withFeature(client, true)
      renderWith(<LiveCard id={card.id} />, client)
      expect(screen.queryByRole('button', { name: /Always allow/ })).toBeNull()
      expect(resolves(client)).toHaveLength(0)
    })
  })

  describe('an action card with a long body', () => {
    it('shows its title and Deny / Always allow / Approve without opening anything', () => {
      const card = makeCard({
        kind: 'generic',
        ...KIND_CARDS.generic,
        title: 'Run the nightly cleanup',
        body: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'),
      })
      const client = setup({ cards: [card] })
      withFeature(client, true)
      renderWith(<LiveCard id={card.id} />, client)
      expect(screen.getByText('Run the nightly cleanup')).toBeTruthy()
      for (const name of ['Deny', 'Always allow approvals', 'Approve'])
        expect(screen.getByRole('button', { name })).toBeTruthy()
    })
  })

  describe('card error copy', () => {
    it('open_in_app: a high-risk card answered from a notification', async () => {
      expect(errorCopy(new TalosClientError('open_in_app'), 'Talos', null)).toMatch(
        /in the app, not from a notification/,
      )
      const card = makeCard()
      const client = setup({ cards: [card] })
      client.resolveCard = async () => {
        throw new TalosClientError('open_in_app')
      }
      renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Send' })))
      expect((await screen.findByRole('alert')).textContent).toBe(OPEN_IN_APP_COPY)
    })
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
  const covers = () => screen.getByTestId('card-always-covers')
  const details = () => userEvent.click(screen.getByTestId('permission-open'))
  const resolves = (client: ReturnType<typeof setup>) => client.sent.filter((f) => f.type === 'card.resolve')

  describe('the Always allow button on a permission card', () => {
    it('says the rule and the thread by name, in plain words', async () => {
      const c = make('general')
      renderWith(<LiveCard id={c.id} />, withFeature(c))
      expect(covers().textContent).toMatch(/this exact command from now on.*General/)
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
        await details()
        const session = screen.getByRole('button', { name: /until your agent restarts/ })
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
})

// Permission cards for Talos's own tools (#1782): plain title and summary, never the tool id or raw JSON as the face of the card.
describe('talos tool permission', () => {
  const NOW = Date.parse('2030-03-05T15:00:00.000Z')
  const make = (tool_name: string, input: unknown, extra: object = {}) =>
    composePermissionCard({
      request: {
        request_id: 'abcde',
        tool_name,
        description: 'Change a setting',
        input_preview: JSON.stringify(input),
      },
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
      thread_id: 'general',
      now: NOW,
      client_version: '2.1.312',
      ...extra,
    })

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

  describe('a permission card for a Talos tool', () => {
    it('config_propose: a plain title and summary, no tool id and no raw JSON on the card face', () => {
      const c = make('mcp__talos-app__config_propose', propose)
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByRole('heading').textContent).toBe('Change a Talos setting: Colour theme to \u201cdark\u201d')
      const face = screen.getAllByTestId('permission-preview').map((p) => p.textContent)
      expect(face).toEqual([
        'Colour theme: \u201cdark\u201d',
        "Why, in your agent's words: \u201cYou asked\u201d",
        'There is a little more to this in Details.',
      ])
      expect(screen.getByRole('heading').textContent).not.toContain('mcp__talos-app__')
      expect(screen.getByRole('button', { name: /^Allow:/ })).toBeTruthy()
    })

    it('Details still shows the whole raw call, to its real end', async () => {
      const c = make('mcp__talos-app__config_propose', propose)
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      await userEvent.click(screen.getByTestId('permission-open'))
      const sheet = screen.getByTestId('permission-details')
      expect(within(sheet).getByTestId('permission-call').textContent).toContain('"changes"')
      expect(sheet.textContent).toContain('mcp__talos-app__config_propose')
      expect(screen.getByTestId('permission-tail').textContent).toContain('"value":"dark"}]}')
    })

    it('the bound title and body are unchanged, so every other app still accepts Allow', () => {
      const c = make('mcp__talos-app__config_propose', propose)
      expect(c.title).toBe('Allow mcp__talos-app__config_propose?')
      expect(c.body).toContain('"changes"')
    })

    it('another Talos tool gets its table title; a name outside the closed list gets none', () => {
      expect(words('restart_main', {})?.title).toBe('Restart the main agent')
      expect(words('restart_main', {})?.lines).toEqual(['No details.'])
      expect(faceWords(words('handoff', { thread_id: 'g', type: 'TASK', text: 'x '.repeat(300) })!).unsure).toBe(false)
      const quoted = words('handoff', { thread_id: 'g', type: 'TASK', text: 'Is "Lake" right?' })!
      expect(faceWords(quoted).lines).toContain('Message: \u201cIs "Lake" right?\u201d')
    })

    it('several changes read as one line each, with the reason', () => {
      const two = { ...propose, changes: [...propose.changes, { path: 'alerts', value: true }] }
      expect(words('config_propose', two)).toEqual({
        title: 'Change 2 Talos settings',
        lines: ['Colour theme → "dark"', 'alerts → true', 'Why: "You asked"', 'In thread: "general"'],
      })
    })

    it('job_steps: the card names the job and its steps, never a change of settings', () => {
      const start = { name: 'Trip \u2192 Rome', steps: ['Find flights', 'Book'] }
      const said = words('job_steps', { thread_id: 'g', start })
      expect(said && faceWords(said)).toMatchObject({ title: 'Keep track of a longer job?', unsure: false })
      expect(said?.lines.slice(0, 3)).toEqual(['Job: "Trip \u2192 Rome"', 'Step 1: "Find flights"', 'Step 2: "Book"'])
      expect(words('job_steps', { start, done: 'x' })).toBeUndefined()
    })

    it('wake_me: the time in everyday words; anything but a plain time stays as it was written', () => {
      const face = (input: object) => faceWords(words('wake_me', input) ?? { title: '', lines: [] }).lines[0]
      expect(face({ in_minutes: 30 })).toBe('In 30 minutes')
      expect(face({ at: '2026-12-25T09:00' })).toBe('When: Friday, December 25, 2026, 9:00 AM')
      const odd = ['2026-02-31T09:00', '2026-12-25T09:00:30', '2026-12-25T09:00+13:45', 'soon']
      expect(odd.map((at) => face({ at }))).toEqual(odd.map((at) => `When: \u201c${at}\u201d`))
    })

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

    it('a call that fails closed is named by its tool, with the raw call in Details', async () => {
      const c = make('mcp__talos-app__config_propose', { changes: [] })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByRole('heading').textContent).toBe('Use the connector \u201ctalos-app\u201d?')
      await userEvent.click(screen.getByTestId('permission-open'))
      expect(screen.getByTestId('permission-call').textContent).toContain('changes')
    })

    it('a tool that is not Talos\u2019s own gets its own title', () => {
      const c = make('Bash', { command: 'ls' })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.getByRole('heading').textContent).toBe('Look into a folder?')
    })

    // R1-1: a value is its JSON text, so different values never read the same
    it('values that differ read differently: quotes, null, numbers and trailing spaces', () => {
      const line = (v: unknown) => words('wake_me', { text: v })?.lines[0]
      const all = ['empty', '', null, '1', 1, 'x', 'x ', true, 'true'].map((v) => line(v))
      expect(new Set(all).size).toBe(all.length)
      expect(line('empty')).toBe('text: "empty"')
      expect(line(null)).toBe('text: null')
      expect(line(1)).toBe('text: 1')
      expect(line('x ')).toBe('text: "x "')
      const cfg = (v: unknown) => words('config_propose', { ...propose, changes: [{ path: 'p', value: v }] })?.lines[0]
      expect(new Set([cfg(null), cfg(''), cfg('null'), cfg('1'), cfg(1)]).size).toBe(5)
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

    // R1-3
    it('a card that loses Allow stays raw, even with a valid config_propose input', () => {
      const c = make('mcp__talos-app__config_propose', propose, { repeated: true })
      renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
      expect(screen.queryByRole('button', { name: /^Allow:/ })).toBeNull()
      expect(screen.getByRole('heading').textContent).toBe('Use the connector \u201ctalos-app\u201d?')
      expect(screen.queryByTestId('permission-preview')).toBeNull()
    })

    it('config_propose: 8 changes are shown, 9 fall back to raw', () => {
      const n = (k: number) => ({ ...propose, changes: [...Array(k).keys()].map((i) => ({ path: `p${i}`, value: i })) })
      expect(words('config_propose', n(8))?.title).toBe('Change 8 Talos settings')
      expect(words('config_propose', n(9))).toBeUndefined()
    })

    it('a line too long when its parts are put together falls back to raw', () => {
      const long = { ...propose, changes: [{ path: 'p'.repeat(120), value: 'v'.repeat(120) }] }
      expect(words('config_propose', long)).toBeUndefined()
      expect(words('wake_me', { ['k'.repeat(120)]: 'v'.repeat(120) })).toBeUndefined()
    })

    // R1-4: the settings card's own label for a known path, its value words only when they say more than the value and stay unambiguous
    it('every known setting label belongs to one path', () => {
      const rows = AGENT_SETTING_PATHS.filter((p) => p !== 'threads')
      const labels = rows.map((p) => labelOfPath(p))
      expect(new Set(labels).size).toBe(labels.length)
      expect(rows.every((p) => labelOfPath(p) !== p)).toBe(true)
    })

    // value words only when they add something: 7 and "7" both read "7 days", true and the string "on" both read "on", and when_voice
    // and never both read "never", so the JSON text tells them apart; a path the settings card does not know, or a thread path, stays raw
    it.each<[string, unknown, string]>([
      ['media_keep_days', null, `${labelOfPath('media_keep_days')} → for good`],
      ['media_keep_days', 7, `${labelOfPath('media_keep_days')} → 7`],
      ['notifications.master', true, `${labelOfPath('notifications.master')} → true`],
      ['voice_notes.reply_with_voice', 'when_voice', 'Spoken replies → "when_voice"'],
      ['voice_notes.reply_with_voice', 'never', 'Spoken replies → "never"'],
      ['nope.x', 1, 'nope.x → 1'],
      ['threads.a b.name', 'x', 'threads.a b.name → "x"'],
    ])('%s set to %j reads by its label, its value in words only when that is clear', (path, value, said) => {
      const title = words('config_propose', { ...propose, changes: [{ path, value }] })?.title
      expect(title).toBe(`Change a Talos setting: ${said}`)
    })

    it('a value the setting cannot hold gets no settings words', () => {
      expect(describeValue('media_keep_days', null)).toBe('for good')
      const window = words('config_propose', { ...propose, changes: [{ path: 'quiet_window', value: true }] })
      expect(window?.title).not.toContain('undefined')
    })
  })
})
