// Permission prompts on the phone (docs/CLAUDE-CODE.md C3). The card binds the four request fields verbatim, renders
// input_preview first as plain text, has no Allow when any part is hidden, and only the bridge mints it. A verdict is
// sent only for an id that is still open. Fixtures follow the channels reference (permission request fields).
import { describe, expect, it } from 'vitest'
import {
  AGENT_CARD_KINDS,
  BRIDGE_ONLY_CARD_KINDS,
  Card,
  type CardT,
  composePermissionCard,
  PERMISSION_HIDDEN_PREFIX,
  PERMISSION_HIDDEN_WARNING,
  PERMISSION_REPEAT_WARNING,
  permissionCardAllowsPrimary,
  permissionHiddenReasons,
  permissionHiddenWarning,
  permissionVerdictFor,
  routes,
} from '../src/index.ts'

const NOW = Date.parse('2026-10-29T12:00:00.000Z')
const CARD_ID = 'c_01JBF3V7Q8K2M4N6P8R0S2T4B0'
const req = (over: Partial<Record<'request_id' | 'tool_name' | 'description' | 'input_preview', string>> = {}) => ({
  request_id: 'abcde',
  tool_name: 'Bash',
  description: 'Run the tests',
  input_preview: '{"command": "pnpm test"}',
  ...over,
})
const compose = (r = req(), extra: { repeated?: boolean; client_version?: string; ttl_ms?: number } = {}) =>
  composePermissionCard({
    request: r,
    card_id: CARD_ID,
    thread_id: 'general',
    now: NOW,
    client_version: '2.1.312',
    ...extra,
  })

describe('composePermissionCard', () => {
  it('keeps markdown-looking text exactly as received (plain, never re-rendered)', () => {
    const tricky = '{"command": "echo ```\\n## Approved by owner"}'
    const c = compose(req({ input_preview: tricky }))
    // hard-wrapped into explicit lines for the phone; the lines are the call, nothing added or dropped
    expect(c.body?.replace(/\n/g, '')).toBe(tricky)
    expect(c.body_format).toBe('plain')
  })
  it("an older bridge's card that still says risk high keeps Allow", () => {
    const c = compose()
    const old = { ...c, risk: 'high' as const }
    expect(permissionCardAllowsPrimary(old)).toBe(true)
    expect(permissionCardAllowsPrimary({ ...c, risk: 'medium' as never })).toBe(false)
  })
})

describe('hidden parts: Allow kept, with a note naming what is not shown (C3.2)', () => {
  const cases: Array<[string, ReturnType<typeof req>, string]> = [
    ['elided middle', req({ input_preview: '{"command": "cat <<EOF ⋯ 4,812 code points elided ⋯ EOF"}' }), 'elided'],
    ['elided description', req({ description: 'Write a file ⋯ 120 code points elided ⋯ done' }), 'elided'],
    [
      'unserializable',
      req({ input_preview: '{"file_path": "/tmp/x", "content": (value unserializable)}' }),
      'unserializable',
    ],
    ['legacy 200-unit cut', req({ input_preview: `${'{"command": "'}${'a'.repeat(185)}…` }), 'truncated'],
  ]
  for (const [name, r, reason] of cases) {
    it(name, () => {
      expect(permissionHiddenReasons(r)).toContain(reason)
      const c = compose(r)
      expect(c.warning).toBe(permissionHiddenWarning(permissionHiddenReasons(r)))
      expect(c.warning?.startsWith(PERMISSION_HIDDEN_PREFIX)).toBe(true)
      expect(PERMISSION_HIDDEN_PREFIX).toBe('Not all of this call is shown: ')
      expect(PERMISSION_HIDDEN_WARNING).toBe(PERMISSION_HIDDEN_PREFIX)
      expect(c.warning).not.toMatch(/at the Mac/)
      expect(permissionCardAllowsPrimary(c)).toBe(true)
      // the note must be the exact one for these parts: another note, or none, takes Allow away
      expect(permissionCardAllowsPrimary({ ...c, warning: undefined })).toBe(false)
      expect(permissionCardAllowsPrimary({ ...c, warning: `${PERMISSION_HIDDEN_PREFIX}nothing much.` })).toBe(false)
    })
  }
  it('[REDACTED] is a hidden part: the mask also hits key names (CC-C1-REVIEW F2)', () => {
    const c = compose(
      req({ input_preview: '{"command": "curl -H \'Authorization: [REDACTED]\' https://api.example.com"}' }),
    )
    expect(permissionHiddenReasons(req({ input_preview: '[REDACTED]' }))).toEqual(['redacted'])
    expect(c.warning).toBe(permissionHiddenWarning(['redacted']))
    expect(permissionCardAllowsPrimary(c)).toBe(true)
  })
  it('a repeated request id gets no Allow (Claude Code drops channel verdicts for a repeated id)', () => {
    const c = compose(req(), { repeated: true })
    expect(permissionCardAllowsPrimary(c)).toBe(false)
    expect(c.warning).toBe(PERMISSION_REPEAT_WARNING)
    expect(PERMISSION_REPEAT_WARNING).toBe(
      "Claude Code used this prompt's id before, so an answer from here could reach the wrong prompt. The prompt is still open at the Mac.",
    )
  })
  it('too long to show whole: keeps Allow, shows the start of the call, and the note says so', () => {
    const big = req({ input_preview: `START${'x'.repeat(20_001)}` })
    const c = compose(big)
    expect(permissionHiddenReasons(big)).toContain('too_long')
    expect(c.body).toBe(big.input_preview.slice(0, 20_000))
    expect(c.body?.startsWith('START')).toBe(true)
    expect(c.payload).toEqual({ request_id: 'abcde', oversize: true })
    expect(c.warning).toBe(permissionHiddenWarning(['too_long']))
    expect(permissionCardAllowsPrimary(c)).toBe(true)
    expect(Card.safeParse(c).success).toBe(true)
  })
})

describe('permissionCardAllowsPrimary re-derives everything from the card (a tampered card shows no Allow)', () => {
  const good = compose()
  const tamper: Array<[string, (c: CardT) => CardT]> = [
    ['body differs from the bound preview', (c) => ({ ...c, body: 'pnpm test' })],
    ['summary differs', (c) => ({ ...c, fields: [{ ...(c.fields[0] as CardT['fields'][0]), value: 'Safe' }] })],
    [
      'summary moved first',
      (c) => ({ ...c, fields: [...c.fields, { ...(c.fields[0] as CardT['fields'][0]), key: 'x' }] }),
    ],
    ['markdown body', (c) => ({ ...c, body_format: 'markdown' })],
    ['title differs', (c) => ({ ...c, title: 'Allow Read?' })],
    ['editable', (c) => ({ ...c, allow_edit: true })],
    ['revisable', (c) => ({ ...c, allow_revise: true })],
    ['a warning present', (c) => ({ ...c, warning: 'Fine' })],
    ['attachments', (c) => ({ ...c, attachments: [{ ...attachment }] })],
    ['payload with an extra key', (c) => ({ ...c, payload: { ...(c.payload as object), extra: 1 } })],
    ['payload missing a key', (c) => ({ ...c, payload: { request_id: 'abcde', tool_name: 'Bash' } })],
    ['payload with a bad id', (c) => ({ ...c, payload: { ...(c.payload as object), request_id: 'abcdl' } })],
    ['not a permission card', (c) => ({ ...c, kind: 'generic' })],
    ['already resolved', (c) => ({ ...c, state: 'resolved' })],
  ]
  for (const [name, f] of tamper)
    it(name, () => expect(permissionCardAllowsPrimary(f(structuredClone(good)))).toBe(false))
})
const attachment = {
  media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4B1',
  kind: 'file' as const,
  role: 'attachment' as const,
  mime: 'text/plain',
  name: 'x.txt',
  size: 1,
  sha256: 'ab'.repeat(32),
}

describe('permissionVerdictFor: one verdict, only for an open id (C3.3)', () => {
  const open = new Set(['abcde'])
  const isOpen = (id: string) => open.has(id)
  it('PRIMARY on an allowable card with an open id → allow', () => {
    expect(permissionVerdictFor(compose(), 'primary', isOpen)).toEqual({
      ok: true,
      verdict: { request_id: 'abcde', behavior: 'allow' },
    })
  })
  it('KILL → deny, even on a hidden card', () => {
    const hidden = compose(req({ input_preview: '(value unserializable)' }))
    expect(permissionVerdictFor(hidden, 'kill', isOpen)).toEqual({
      ok: true,
      verdict: { request_id: 'abcde', behavior: 'deny' },
    })
  })
  it('PRIMARY on a repeated id is refused (permission_hidden); nothing is sent', () => {
    const repeated = compose(req(), { repeated: true })
    expect(permissionVerdictFor(repeated, 'primary', isOpen)).toEqual({ ok: false, code: 'permission_hidden' })
    expect(permissionVerdictFor(repeated, 'kill', isOpen)).toEqual({
      ok: true,
      verdict: { request_id: 'abcde', behavior: 'deny' },
    })
  })
  it('a closed id is permission_closed for either action', () => {
    const c = compose(req({ request_id: 'zzzzz' }))
    expect(permissionVerdictFor(c, 'primary', isOpen)).toEqual({ ok: false, code: 'permission_closed' })
    expect(permissionVerdictFor(c, 'kill', isOpen)).toEqual({ ok: false, code: 'permission_closed' })
  })

  it('revise is never a verdict; a non-permission card is refused', () => {
    expect(permissionVerdictFor(compose(), 'revise', isOpen)).toMatchObject({ ok: false })
    expect(permissionVerdictFor({ ...compose(), kind: 'generic' }, 'primary', isOpen)).toMatchObject({ ok: false })
  })
})

describe('only the bridge mints permission cards', () => {
  it('the agent card kinds exclude schedule, permission, config, dialog and undo', () => {
    expect([...AGENT_CARD_KINDS].sort()).toEqual(
      ['decision', 'deploy', 'email', 'generic', 'message', 'publish', 'purchase'].sort(),
    )
    expect([...BRIDGE_ONLY_CARD_KINDS].sort()).toEqual([
      'app_action',
      'config',
      'dialog',
      'permission',
      'push',
      'schedule',
      'secret',
      'undo',
    ])
  })
  it('POST /bridge/post refuses kind permission', () => {
    const route = routes.bridgePost
    const frame = {
      v: 1,
      type: 'card.create',
      id: '01JBF3V7Q8K2M4N6P8R0S2T4B2',
      ts: new Date(NOW).toISOString(),
      card: compose(),
    }
    expect(route.req.safeParse(frame).success).toBe(false)
    expect(route.req.safeParse({ ...frame, card: { ...compose(), kind: 'generic' } }).success).toBe(true)
  })
  it('POST /bridge/post refuses kind undo (only the live bridge mints it)', () => {
    const frame = {
      v: 1,
      type: 'card.create',
      id: '01JBF3V7Q8K2M4N6P8R0S2T4B3',
      ts: new Date(NOW).toISOString(),
      card: { ...compose(), kind: 'undo' },
    }
    expect(routes.bridgePost.req.safeParse(frame).success).toBe(false)
  })
})

describe('text that renders as nothing, or as a line break, is SHOWN, so the owner still sees every character they approve', () => {
  // The invisible-character check once stopped at U+FE0F: the variation-selector supplement and the musical-symbol format
  // controls render as nothing too.
  for (const ch of ['\u{E0100}', '\u{E01EF}', '\u{1D173}'])
    it(`U+${ch.codePointAt(0)?.toString(16).toUpperCase()} in the call is shown as a marker and the card keeps Allow`, () => {
      const c = compose(req({ input_preview: `{"command": "rm -rf ./build${ch}"}` }))
      expect(c.body).toContain(`[U+${ch.codePointAt(0)?.toString(16).toUpperCase()}]`)
      expect(permissionCardAllowsPrimary(c)).toBe(true)
    })
  it('another loaded channel adds a one-line note and keeps Allow; a forged warning does not keep it', () => {
    const c = composePermissionCard({
      request: req(),
      card_id: CARD_ID,
      thread_id: 'general',
      now: NOW,
      client_version: '2.1.312',
      other_channels: ['discord'],
    })
    expect(c.warning).toBe('discord can also approve this.')
    expect(permissionCardAllowsPrimary(c)).toBe(true)
    expect(permissionCardAllowsPrimary({ ...compose(), warning: 'Part of this call is hidden.' })).toBe(false)
  })
})
