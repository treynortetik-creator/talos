import { describe, expect, it } from 'vitest'
import {
  type CardT,
  composePermissionCard,
  PERMISSION_HIDDEN_PREFIX,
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
      expect(permissionCardAllowsPrimary(c)).toBe(true)
      // the note must be the exact one for these parts: another note, or none, takes Allow away
      expect(permissionCardAllowsPrimary({ ...c, warning: undefined })).toBe(false)
      expect(permissionCardAllowsPrimary({ ...c, warning: `${PERMISSION_HIDDEN_PREFIX}nothing much.` })).toBe(false)
    })
  }
})

describe('permissionCardAllowsPrimary re-derives everything from the card (a tampered card shows no Allow)', () => {
  const good = compose()
  const tamper: Array<[string, (c: CardT) => CardT]> = [
    ['misleading summary', (c) => ({ ...c, summary: 'Harmless' })],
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
})

describe('only the bridge mints permission cards', () => {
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
})
