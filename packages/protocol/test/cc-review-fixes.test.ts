// gate-reads: packages/protocol/fixtures/claude-code/*
// Fixes for the PR #32 review (R1-R4, L4, L7): failing first against 3d7793d, alongside the reviewer's review-c0.test.ts.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  type CardT,
  checkSessionControl,
  composePermissionCard,
  DEFAULT_SESSION_MODELS,
  inventoryCommandsFromEngine,
  type PaletteContext,
  PERMISSION_OLD_CLIENT_WARNING,
  permissionCardAllowsPrimary,
  permissionClientVerified,
  planPaletteRun,
  type SessionInventoryT,
  type SessionStateT,
  sessionStateFromEngine,
  sessionStateFromStatusline,
} from '../src/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = (n: string) => JSON.parse(readFileSync(join(here, '..', 'fixtures', 'claude-code', n), 'utf8'))
const NOW = Date.parse('2026-10-29T12:00:00.000Z')
const AT = new Date(NOW).toISOString()
const req = (over: Record<string, string> = {}) => ({
  request_id: 'abcde',
  tool_name: 'Bash',
  description: 'List files',
  input_preview: '{"command": "ls"}',
  ...over,
})
/** `null` = the bridge could not read a client version. */
const compose = (over: Record<string, string> = {}, client_version: string | null = '2.1.312') =>
  composePermissionCard({
    request: req(over),
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4F0',
    thread_id: 'general',
    now: NOW,
    ...(client_version === null ? {} : { client_version }),
  })

describe('R1: the Claude Code version floor on the permission path', () => {
  for (const v of [undefined, '', '2.1.233', '2.1.211', '2.0.999', '1.9.400', 'claude-code', '2.1', 'v2.1.300']) {
    it(`client version ${JSON.stringify(v)}: Allow kept, with the old-client note`, () => {
      expect(permissionClientVerified(v)).toBe(false)
      const c = compose({}, v ?? null)
      expect(permissionCardAllowsPrimary(c)).toBe(true)
      expect(c.warning).toBe(PERMISSION_OLD_CLIENT_WARNING)
      expect(PERMISSION_OLD_CLIENT_WARNING).toBe(
        'This Claude Code is older than 2.1.234, so a hidden part of the call may not be marked. Check it before you allow.',
      )
    })
  }
  for (const v of ['2.1.234', '2.1.312', '2.2.0', '3.0.0', '2.1.312 (Claude Code)']) {
    it(`client version ${v}: Allow`, () => {
      expect(permissionClientVerified(v)).toBe(true)
      expect(permissionCardAllowsPrimary(compose({}, v))).toBe(true)
    })
  }
})

describe('L4: Allow also requires no summary line and a known risk', () => {
  const good = compose()
  it('a summary line removes Allow', () => {
    expect(permissionCardAllowsPrimary({ ...good, summary: 'Harmless' } as CardT)).toBe(false)
  })
  it('either risk keeps Allow (an older bridge says high); any other value removes it', () => {
    expect(good.risk).toBe('low')
    expect(permissionCardAllowsPrimary({ ...good, risk: 'high' })).toBe(true)
    expect(permissionCardAllowsPrimary({ ...good, risk: 'medium' as never })).toBe(false)
  })
})

describe('R2: documented field names, real-shaped payloads', () => {
  it('$.session.usage() as the mods reference shapes it: percentUsed, resetsAt as ISO or epoch ms', () => {
    const f = fixture('session-usage.json')
    const r = sessionStateFromEngine(f.session, { source: 'mod', capabilities: [], at: AT })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.state.rate_limits).toEqual([
      { kind: 'five_hour', percent: 23.5, resets_at: '2026-10-29T15:00:00.000Z' },
      { kind: 'seven_day', percent: 41.2, resets_at: new Date(1793260800000).toISOString() },
    ])
    expect(r.state.context).toEqual({ tokens: 182000, window: 1000000, percent: 18.2 })
    expect(r.state.cost_usd).toBe(1.42)
  })
  it('the status line JSON from the statusline docs (verbatim sample)', () => {
    const f = fixture('statusline.json')
    const r = sessionStateFromStatusline(f.statusline, { at: AT })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const s = r.state
    expect(s.source).toBe('statusline')
    expect(s.capabilities).toEqual([])
    expect(s.model).toEqual({ id: 'claude-opus-5-5', display: 'Opus' })
    expect(s.effort).toBe('high')
    expect(s.context).toEqual({ window: 200000, percent: 8 })
    expect(s.cost_usd).toBe(0.01234)
    expect(s.rate_limits).toEqual([
      { kind: 'five_hour', percent: 23.5, resets_at: new Date(1738425600 * 1000).toISOString() },
      { kind: 'seven_day', percent: 41.2, resets_at: new Date(1738857600 * 1000).toISOString() },
      // the docs sample carries the company limit's dollars and period: the spend meter keeps them
      {
        kind: 'spend_limit',
        percent: 62.8,
        resets_at: new Date(1740787200 * 1000).toISOString(),
        used_usd: 314.12,
        limit_usd: 500,
        period: 'monthly',
      },
    ])
  })
})

describe('R3: controls are keyed on (source, name)', () => {
  const inventory: SessionInventoryT = {
    commands: inventoryCommandsFromEngine([
      { name: 'context', description: '/context', source: 'builtin' },
      { name: 'context', description: 'My context skill', source: 'user' },
      { name: 'usage', description: '/usage', source: 'builtin' },
    ]).commands,
    models: [],
    efforts: [],
    mcp_servers: [],
    plugins: [],
    at: AT,
  }
  const state: SessionStateT = {
    session_id: 's1',
    source: 'mod',
    capabilities: ['command'],
    busy: false,
    rate_limits: [],
    surfaces: [],
    at: AT,
  }
  const ctx: PaletteContext = { inventory, allowedModels: DEFAULT_SESSION_MODELS }
  const check = (over: Record<string, unknown>) =>
    checkSessionControl(
      { action: 'command', ts: AT, ...over },
      { now: NOW, state, inventory, allowedModels: DEFAULT_SESSION_MODELS },
    )
  it('the palette types the shadowed built-in (never the mod) and still sends the skill as a message', () => {
    expect(planPaletteRun({ source: 'builtin', name: 'context', args: '' }, ctx)).toEqual({
      ok: true,
      kind: 'control',
      action: 'type_command',
      command: 'context',
    })
    expect(planPaletteRun({ source: 'user', name: 'context', args: '' }, ctx)).toEqual({
      ok: true,
      kind: 'message',
      text: '/context',
    })
  })
  it('the bridge refuses a shadowed built-in even with source builtin', () => {
    expect(check({ command: 'context', source: 'builtin' })).toMatchObject({ ok: false, code: 'command_not_allowed' })
  })
  it('the bridge refuses a command control with no source, or a non-builtin source', () => {
    expect(check({ command: 'usage' })).toMatchObject({ ok: false, code: 'command_not_allowed' })
    expect(check({ command: 'usage', source: 'user' })).toMatchObject({ ok: false, code: 'command_not_allowed' })
    expect(check({ command: 'usage', source: 'builtin' })).toEqual({ ok: true })
  })
})
