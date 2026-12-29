import { describe, expect, it } from 'vitest'
import {
  checkSessionControl,
  DEFAULT_SESSION_MODELS,
  inventoryCommandsFromEngine,
  isClaudeAiUrl,
  ModControl,
  type PaletteContext,
  planPaletteRun,
  SessionInventory,
  type SessionInventoryT,
  SessionState,
  type SessionStateT,
} from '../src/index.ts'

const AT = '2026-10-29T12:00:00.000Z'
const NOW = Date.parse(AT)

const inventory: SessionInventoryT = SessionInventory.parse({
  commands: [
    { name: 'context', description: 'Show context', source: 'builtin', route: 'control' },
    { name: 'model', description: 'Switch model', source: 'builtin', route: 'control' },
    { name: 'compact', description: 'Compact', source: 'builtin', route: 'control' },
    { name: 'permissions', description: 'Permissions', source: 'builtin', route: 'local_only' },
    { name: 'deploy', description: 'Plugin command', source: 'plugin', plugin: 'ops', route: 'message' },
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

describe('planPaletteRun: what the phone sends for a picked command', () => {
  it('typed arguments with a newline, a control character or over 500 characters are refused', () => {
    for (const args of ['a\nb', 'a\r', 'a\u001b[2J', 'x'.repeat(501)])
      expect(planPaletteRun({ source: 'builtin', name: 'compact', args }, { ...ctx, modOnline: false })).toMatchObject({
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
  it('refuses an unlisted name under any source, and a source that is not the listed row’s, both ways', () => {
    expect(checkSessionControl(typed({ command: 'not-listed' }), noMod).ok).toBe(false)
    expect(checkSessionControl(typed({ command: 'deploy', source: 'builtin' }), noMod).ok).toBe(false)
    expect(checkSessionControl(typed({ source: 'plugin' }), noMod).ok).toBe(false)
    // no list at all: only a fixed built-in stands in, never a skill
    const none = { ...noMod, inventory: undefined }
    expect(checkSessionControl(typed({ command: 'deploy', source: 'plugin' }), none)).toMatchObject({ ok: false })
    expect(checkSessionControl(typed({ source: 'nonsense' }), noMod)).toMatchObject({ ok: false })
  })
  it('a session that is not an SDK one (a tmux pane) types built-ins only: a listed skill is refused', () => {
    expect(checkSessionControl(typed({ command: 'deploy', source: 'plugin' }), pane).ok).toBe(false)
    expect(checkSessionControl(typed(), pane)).toEqual({ ok: true })
    expect(checkSessionControl(typed({ command: 'permissions', args: 'x' }), pane)).toEqual({ ok: true })
  })
})

describe('checkSessionControl: the bridge re-check before queuing (C2.3 "the boundary is the bridge")', () => {
  const base = { now: NOW, state, inventory, allowedModels: DEFAULT_SESSION_MODELS }
  it('a stop for another turn is turn_mismatch; a stop while idle is turn_mismatch', () => {
    expect(checkSessionControl(control({ turn_id: 't_old' }), base)).toMatchObject({ ok: false, code: 'turn_mismatch' })
    expect(
      checkSessionControl(control(), { ...base, state: { ...state, busy: false, turn_id: undefined } }),
    ).toMatchObject({ ok: false, code: 'turn_mismatch' })
  })
  it('command: re-checks route, grammar and model list against the current inventory', () => {
    const allowed = (command: string, args?: string, source = 'builtin') =>
      checkSessionControl(control({ action: 'command', command, source, args, turn_id: undefined }), base).ok
    expect(allowed('model', 'opus')).toBe(true)
    expect(allowed('model', 'fable')).toBe(false)
    expect(allowed('permissions')).toBe(false)
    expect(allowed('context', '', 'user')).toBe(false)
    expect(allowed('unknown')).toBe(false)
  })
  it('a skill shadowing a built-in prevents dispatch', () => {
    const commands = inventoryCommandsFromEngine([
      { name: 'context', description: 'Context', source: 'builtin' },
      { name: 'context', description: 'My skill', source: 'user' },
    ]).commands
    const request = control({ action: 'command', command: 'context', source: 'builtin', turn_id: undefined })
    expect(checkSessionControl(request, base).ok).toBe(true)
    expect(checkSessionControl(request, { ...base, inventory: { ...inventory, commands } }).ok).toBe(false)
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
