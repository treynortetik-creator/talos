// Claude Code integration, session side (docs/CLAUDE-CODE.md C2, C4): state and inventory models, the command policy
// keyed on (source, name), the `/` palette plan, session.control re-checks, model and effort rules, the mod link, the
// Sessions view, and the threads text. Everything here fails closed: unknown means refused or greyed.
import { describe, expect, it } from 'vitest'
import {
  CONTROL_STALE_MS,
  checkSessionControl,
  DEFAULT_SESSION_MODELS,
  inventoryCommandsFromEngine,
  isClaudeAiUrl,
  ModControl,
  type PaletteContext,
  planPaletteRun,
  routeFor,
  SessionInventory,
  type SessionInventoryT,
  SessionState,
  type SessionStateT,
  sessionStateFromEngine,
} from '../src/index.ts'

const AT = '2026-10-29T12:00:00.000Z'
const NOW = Date.parse(AT)

const inventory: SessionInventoryT = SessionInventory.parse({
  commands: [
    { name: 'context', description: 'Show context', source: 'builtin', route: 'control' },
    { name: 'model', description: 'Switch model', source: 'builtin', route: 'control' },
    { name: 'effort', description: 'Set effort', source: 'builtin', route: 'control' },
    { name: 'mcp', description: 'MCP servers', source: 'builtin', route: 'control' },
    { name: 'reload-plugins', description: 'Reload', source: 'builtin', route: 'control' },
    { name: 'fast', description: 'Fast mode', source: 'builtin', route: 'control' },
    { name: 'compact', description: 'Compact', source: 'builtin', route: 'control' },
    { name: 'clear', description: 'Clear', source: 'builtin', route: 'control' },
    { name: 'permissions', description: 'Permissions', source: 'builtin', route: 'local_only' },
    {
      name: 'code-review',
      description: 'A project skill that shadows a bundled one',
      source: 'user',
      route: 'message',
    },
    { name: 'deploy', description: 'Plugin command', source: 'plugin', plugin: 'ops', route: 'message' },
    { name: 'standup', description: 'MCP prompt', source: 'mcp', route: 'message' },
  ],
  models: [
    { value: 'default', label: 'Default' },
    { value: 'opus', label: 'Opus' },
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'haiku', label: 'Haiku' },
    { value: 'fable', label: 'Fable' },
  ],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  mcp_servers: [],
  plugins: [],
  at: AT,
})

const state: SessionStateT = SessionState.parse({
  session_id: 's1',
  source: 'mod',
  capabilities: ['stop', 'compact', 'command', 'clear', 'model', 'effort', 'inventory'],
  version: '2.1.312',
  model: { id: 'claude-opus-5-5' },
  busy: true,
  turn_id: 't_live',
  at: AT,
})

const ctx: PaletteContext = { inventory, allowedModels: DEFAULT_SESSION_MODELS }

describe('engine data is parsed leniently (C2.2, review #6)', () => {
  it('accepts usage with tokens and percent missing, and unknown fields', () => {
    const s = sessionStateFromEngine(
      {
        id: 's1',
        model: 'claude-opus-5-5',
        version: '2.1.312',
        usage: { context: { window: 1_000_000 }, rateLimits: [{ kind: 'five_hour', resetsAt: AT, brandNew: 1 }] },
        surfaces: ['cli', 'remote'],
        somethingNew: { a: 1 },
      },
      { source: 'mod', capabilities: ['stop'], at: AT },
    )
    expect(s.ok).toBe(true)
    if (s.ok) {
      expect(s.state.context).toEqual({ window: 1_000_000 })
      expect(s.state.model?.id).toBe('claude-opus-5-5')
      expect(SessionState.safeParse(s.state).success).toBe(true)
    }
  })
  it('drops command rows without a name or a known source, and computes the route itself', () => {
    const r = inventoryCommandsFromEngine([
      { name: 'context', description: 'ctx', source: 'builtin', future: true },
      { name: 'code-review', source: 'user' },
      { description: 'no name', source: 'builtin' },
      { name: 'weird', source: 'remote' },
      { name: 'x'.repeat(65), source: 'plugin' },
      'not an object',
    ])
    expect(r.commands.map((c) => [c.name, c.route])).toEqual([
      ['context', 'control'],
      ['code-review', 'message'],
    ])
    expect(r.dropped).toBe(4)
  })
})

describe('routeFor: keyed on (source, name), never the name alone (C4.2)', () => {
  it('allowlisted built-ins take the control route', () => {
    for (const name of [
      'context',
      'usage',
      'recap',
      'mcp',
      'reload-plugins',
      'model',
      'effort',
      'fast',
      'compact',
      'clear',
    ])
      expect(routeFor({ source: 'builtin', name }), name).toBe('control')
  })
  it('skills, plugin commands and MCP prompts take the message route, even with a built-in name', () => {
    expect(routeFor({ source: 'user', name: 'compact' })).toBe('message')
    expect(routeFor({ source: 'plugin', name: 'model' })).toBe('message')
    expect(routeFor({ source: 'mcp', name: 'standup' })).toBe('message')
  })
})

describe('planPaletteRun: what the phone sends for a picked command', () => {
  it('model: only from the configured list (model_not_allowed otherwise)', () => {
    expect(planPaletteRun({ source: 'builtin', name: 'model', args: 'sonnet' }, ctx)).toEqual({
      ok: true,
      kind: 'control',
      action: 'command',
      command: 'model',
      args: 'sonnet',
    })
    expect(planPaletteRun({ source: 'builtin', name: 'model', args: 'fable' }, ctx)).toMatchObject({
      ok: false,
      code: 'model_not_allowed',
    })
    expect(planPaletteRun({ source: 'builtin', name: 'model', args: '' }, ctx)).toMatchObject({
      ok: false,
      code: 'args_invalid',
    })
  })
  it('typed arguments with a newline, a control character or over 500 characters are refused', () => {
    for (const args of ['a\nb', 'a\r', 'a\u001b[2J', 'x'.repeat(501)])
      expect(planPaletteRun({ source: 'builtin', name: 'compact', args }, { ...ctx, modOnline: false })).toMatchObject({
        ok: false,
        code: 'args_invalid',
      })
  })
  it('a command the inventory does not list under that source is command_changed', () => {
    expect(planPaletteRun({ source: 'builtin', name: 'usage', args: '' }, ctx)).toMatchObject({
      ok: false,
      code: 'command_changed',
    })
    expect(planPaletteRun({ source: 'plugin', name: 'code-review', args: '' }, ctx)).toMatchObject({
      ok: false,
      code: 'command_changed',
    })
  })
  it('arguments with control characters, newlines or over 500 chars are refused (never reach a shell)', () => {
    for (const args of ['a\nb', 'a\u0000', 'a\u001b[2J', 'x'.repeat(501)])
      expect(planPaletteRun({ source: 'user', name: 'code-review', args }, ctx)).toMatchObject({
        ok: false,
        code: 'args_invalid',
      })
  })
})

const control = (over: Record<string, unknown> = {}) => ({
  control_id: '01JBF3V7Q8K2M4N6P8R0S2T4A0',
  thread_id: 'general',
  action: 'stop' as const,
  turn_id: 't_live',
  ts: AT,
  ...over,
})

describe('checkSessionControl: type_command (no mod needed)', () => {
  // an SDK session guards a typed skill itself, so only it is told to type one; the pane context is `noMod` as it is
  const pane = { now: NOW, state: undefined, inventory, allowedModels: DEFAULT_SESSION_MODELS }
  const noMod = { ...pane, typesSkills: true }
  const typed = (over: Record<string, unknown> = {}) =>
    control({ action: 'type_command', turn_id: undefined, command: 'compact', source: 'builtin', ...over })
  it('refuses a stale control, a name outside the inventory, a skill, no source, no inventory', () => {
    const ts = new Date(NOW - CONTROL_STALE_MS - 1).toISOString()
    expect(checkSessionControl(typed({ ts }), noMod)).toMatchObject({ ok: false, code: 'control_stale' })
    expect(checkSessionControl(typed({ command: 'rm' }), noMod)).toMatchObject({ ok: false, code: 'command_changed' })
    expect(checkSessionControl(typed({ command: 'code-review' }), noMod)).toMatchObject({ ok: false })
    expect(checkSessionControl(typed({ source: undefined }), noMod)).toMatchObject({ ok: false })
  })
  it('types a listed plugin, user or mcp row under its own source, with args on one line', () => {
    expect(checkSessionControl(typed({ command: 'deploy', source: 'plugin', args: 'prod' }), noMod)).toEqual({
      ok: true,
    })
    expect(checkSessionControl(typed({ command: 'code-review', source: 'user' }), noMod)).toEqual({ ok: true })
    expect(checkSessionControl(typed({ command: 'standup', source: 'mcp' }), noMod)).toEqual({ ok: true })
    expect(checkSessionControl(typed({ command: 'deploy', source: 'plugin', args: 'a\nb' }), noMod)).toMatchObject({
      ok: false,
      code: 'args_invalid',
    })
  })
  it('refuses an unlisted name under any source, and a source that is not the listed row’s, both ways', () => {
    for (const source of ['plugin', 'user', 'mcp', 'builtin'])
      expect(checkSessionControl(typed({ command: 'not-listed', source }), noMod)).toMatchObject({
        ok: false,
        code: 'command_changed',
      })
    // a skill claimed as a built-in, or as another kind of row
    expect(checkSessionControl(typed({ command: 'deploy', source: 'builtin' }), noMod)).toMatchObject({ ok: false })
    expect(checkSessionControl(typed({ command: 'deploy', source: 'user' }), noMod)).toMatchObject({ ok: false })
    // a built-in claimed as a plugin or user row
    expect(checkSessionControl(typed({ command: 'compact', source: 'plugin' }), noMod)).toMatchObject({ ok: false })
    expect(checkSessionControl(typed({ command: 'compact', source: 'user' }), noMod)).toMatchObject({ ok: false })
    // no list at all: only a fixed built-in stands in, never a skill
    const none = { ...noMod, inventory: undefined }
    expect(checkSessionControl(typed({ command: 'deploy', source: 'plugin' }), none)).toMatchObject({ ok: false })
    expect(checkSessionControl(typed({ source: 'nonsense' }), noMod)).toMatchObject({ ok: false })
  })
  it('a session that is not an SDK one (a tmux pane) types built-ins only: a listed skill is refused', () => {
    for (const [command, source] of [
      ['deploy', 'plugin'],
      ['code-review', 'user'],
      ['standup', 'mcp'],
    ])
      expect(checkSessionControl(typed({ command, source, args: 'prod' }), pane)).toMatchObject({
        ok: false,
        code: 'command_not_allowed',
        message: 'Only built-in commands are typed.',
      })
    expect(
      checkSessionControl(typed({ command: 'deploy', source: 'plugin' }), { ...pane, typesSkills: false }),
    ).toMatchObject({
      ok: false,
    })
    expect(checkSessionControl(typed(), pane)).toEqual({ ok: true })
    expect(checkSessionControl(typed({ command: 'permissions', args: 'x' }), pane)).toEqual({ ok: true })
  })
  it('an app that calls a listed skill a built-in is told it is out of date, not that the list changed', () => {
    const old = checkSessionControl(typed({ command: 'deploy', source: 'builtin' }), noMod)
    expect(old).toMatchObject({
      ok: false,
      code: 'command_not_allowed',
      message: 'This app is out of date for this command. Update the app, or reload the page.',
    })
    // a name that is a built-in AND a skill (the skill shadows it) is still a legitimate built-in claim
    const both = {
      ...noMod,
      inventory: {
        ...inventory,
        commands: [
          ...inventory.commands,
          { name: 'compact', description: 'x', source: 'user' as const, route: 'message' as const },
        ],
      },
    }
    expect(checkSessionControl(typed({ command: 'compact' }), both)).toEqual({ ok: true })
    // a name nobody lists is still command_changed
    expect(checkSessionControl(typed({ command: 'nope', source: 'builtin' }), noMod)).toMatchObject({
      code: 'command_changed',
    })
  })
})

describe('checkSessionControl: the bridge re-check before queuing (C2.3 "the boundary is the bridge")', () => {
  const base = { now: NOW, state, inventory, allowedModels: DEFAULT_SESSION_MODELS }
  it('a control older than 2 minutes is control_stale', () => {
    const ts = new Date(NOW - CONTROL_STALE_MS - 1).toISOString()
    expect(checkSessionControl(control({ ts }), base)).toMatchObject({ ok: false, code: 'control_stale' })
  })
  it('a control from the future beyond clock skew is stale too', () => {
    const ts = new Date(NOW + 5 * 60_000).toISOString()
    expect(checkSessionControl(control({ ts }), base)).toMatchObject({ ok: false, code: 'control_stale' })
  })
  it('a stop for another turn is turn_mismatch; a stop while idle is turn_mismatch', () => {
    expect(checkSessionControl(control({ turn_id: 't_old' }), base)).toMatchObject({ ok: false, code: 'turn_mismatch' })
    expect(
      checkSessionControl(control(), { ...base, state: { ...state, busy: false, turn_id: undefined } }),
    ).toMatchObject({ ok: false, code: 'turn_mismatch' })
  })
  it('a missing capability is capability_missing; no state at all is capability_missing', () => {
    expect(checkSessionControl(control(), { ...base, state: { ...state, capabilities: ['compact'] } })).toMatchObject({
      ok: false,
      code: 'capability_missing',
    })
    expect(checkSessionControl(control(), { ...base, state: undefined })).toMatchObject({
      ok: false,
      code: 'capability_missing',
    })
  })
  it('command: re-checks route, grammar and model list against the current inventory', () => {
    expect(
      checkSessionControl(
        control({ action: 'command', source: 'builtin', command: 'model', args: 'opus', turn_id: undefined }),
        base,
      ),
    ).toEqual({ ok: true })
    expect(
      checkSessionControl(
        control({ action: 'command', source: 'builtin', command: 'model', args: 'fable', turn_id: undefined }),
        base,
      ),
    ).toMatchObject({ ok: false, code: 'model_not_allowed' })
    expect(
      checkSessionControl(
        control({ action: 'command', source: 'builtin', command: 'permissions', turn_id: undefined }),
        base,
      ),
    ).toMatchObject({ ok: false, code: 'command_not_allowed' })
    const noModel = { ...inventory, commands: inventory.commands.filter((c) => c.name !== 'model') }
    expect(
      checkSessionControl(
        control({ action: 'command', source: 'builtin', command: 'model', args: 'opus', turn_id: undefined }),
        {
          ...base,
          inventory: noModel,
        },
      ),
    ).toMatchObject({ ok: false, code: 'command_changed' })
  })
  it('a session stopped at the Mac refuses new work', () => {
    expect(
      checkSessionControl(control({ action: 'compact', turn_id: undefined }), {
        ...base,
        state: { ...state, stopped_at_mac: true },
      }),
    ).toMatchObject({ ok: false, code: 'stopped_at_mac' })
  })
})

describe('mod link (C2.3)', () => {
  it('a control handed to the mod carries a one-shot model ticket only for a model command', () => {
    const c = {
      control_id: '01JBF3V7Q8K2M4N6P8R0S2T4A0',
      action: 'command',
      command: 'model',
      source: 'builtin',
      args: 'sonnet',
      model_ticket: { to_model: 'sonnet', expires_at: AT },
    }
    expect(ModControl.safeParse(c).success).toBe(true)
    expect(ModControl.safeParse({ ...c, command: 'effort', args: 'high' }).success).toBe(false)
    expect(
      ModControl.safeParse({ ...c, action: 'stop', command: undefined, source: undefined, args: undefined }).success,
    ).toBe(false)
    expect(ModControl.safeParse({ ...c, source: undefined }).success).toBe(false)
  })
})

describe('Sessions view (C4.6)', () => {
  it('session_report URLs must be https://claude.ai/…, nothing else', () => {
    for (const u of ['https://claude.ai/code/session_123', 'https://claude.ai/']) expect(isClaudeAiUrl(u), u).toBe(true)
    for (const u of [
      'http://claude.ai/x',
      'https://claude.ai.evil.example/x',
      'https://evil.example/https://claude.ai/',
      ['https://u', 'claude.ai/x'].join('@'), // userinfo
      'https://claude.ai:8443/x',
      'https://sub.claude.ai/x',
      'javascript:alert(1)',
      ' https://claude.ai/x',
      'https://claude.ai/x\n',
    ])
      expect(isClaudeAiUrl(u), u).toBe(false)
  })
})
