import { describe, expect, it } from 'bun:test'
import { newUlid } from '@talos-app/protocol'
import { readCatalog } from '../../src/apps/catalog.ts'
import { type DecideCtx, decideCall, Limits } from '../../src/apps/policy.ts'
import { AppStore, type ViewRow } from '../../src/apps/views.ts'
import { openHistory } from '../../src/history-store.ts'
import { approvedFixture, tmp } from './helpers.ts'

const NOW0 = Date.parse('2026-10-30T12:00:00Z')

async function mk(over: { direct?: never; fx?: Parameters<typeof approvedFixture>[1] } = {}) {
  const home = tmp()
  const fx = await approvedFixture(home, over.fx ?? {})
  const store = new AppStore(openHistory(`${home}/h.sqlite`))
  const now = NOW0
  const limits = new Limits(() => now)
  const thread = 'general'
  const view: ViewRow = {
    view_id: `av_${newUlid()}`,
    thread_id: thread,
    server: 'probe',
    source: 'local',
    tool: 'show_widget',
    resource_uri: 'ui://probe/view.html',
    approval_key: fx.key,
    shown_at: new Date(now).toISOString(),
    calls_until: new Date(now + 24 * 3600_000).toISOString(),
    state: 'active',
  }
  store.addView(view)
  let label: 'identical' | 'changed' | 'failed' = 'identical'

  const cat = readCatalog(fx.P)
  const ctx = (): DecideCtx => ({
    now,
    catalog: cat.ok ? cat.catalog : undefined,
    store,
    limits,
    pendingCount: () => 0,
    labelCheck: async () => label,
    hasLabelConnection: (s, r) => (s.direct?.type === 'http' || s.direct?.type === 'sse') && r.owner.direct,
  })
  const req = (toolName: string, over2: Record<string, unknown> = {}) => ({
    viewId: view.view_id,
    threadId: thread,
    toolName,
    gesture: true,
    argsBytes: 10,
    ...over2,
  })
  return {
    req,
    decide: (toolName: string, o: Record<string, unknown> = {}) => decideCall(ctx(), req(toolName, o)),
    setLabel: (l: typeof label) => {
      label = l
    },
    ctx,
  }
}
const code = (d: Awaited<ReturnType<typeof decideCall>>) =>
  d.kind === 'fail' ? d.code : d.kind === 'run' ? (d.card ? 'card' : 'run') : '?'

describe('the run rule', () => {
  const on = (m: Awaited<ReturnType<typeof mk>>) => ({ ...m.ctx(), trust: true })
  it('on: the approval key, the rate limits and a changed label still refuse first', async () => {
    const http = {
      direct: { type: 'http' as const, config_fingerprint: 'a'.repeat(64), auth: 'none' as const },
      ownerDirect: true,
    }
    const m = await mk({ fx: http })
    m.setLabel('changed')
    expect(await decideCall(on(m), m.req('read_note'))).toMatchObject({ kind: 'fail', code: 'approval_changed' })
    m.setLabel('failed')
    expect(await decideCall(on(m), m.req('read_note'))).toMatchObject({ kind: 'run', card: true, couldntCheck: true })
    const gone = await decideCall({ ...on(m), catalog: undefined }, m.req('read_note'))
    expect(gone).toMatchObject({ kind: 'fail', code: 'approval_changed' })
  })
})

describe('step 8: the run rule', () => {
  it('a tool with no annotations or a destructive one asks (card); read-only and not destructive runs without one', async () => {
    const m = await mk()
    expect(code(await m.decide('show_widget'))).toBe('card')
    expect(code(await m.decide('set_note'))).toBe('card')
    expect(code(await m.decide('read_note'))).toBe('run')
  })
  it('ask_each_time forces a card even on a read-only label', async () => {
    const m = await mk({ fx: { askEach: ['read_note'] } })
    expect(code(await m.decide('read_note'))).toBe('card')
  })
})
describe('rate limits and budgets (M4.6)', () => {
  it('without a gesture the per-view limit is 6 a minute; with a gesture the normal limit', async () => {
    const m = await mk()
    for (let i = 0; i < 6; i++) expect(code(await m.decide('read_note', { gesture: false }))).toBe('run')
    expect(code(await m.decide('read_note', { gesture: false }))).toBe('rate_limited')
    expect(code(await m.decide('read_note', { gesture: true }))).toBe('run')
  })
  it('three limit hits by one view in ten minutes close it (abuse rule); two do not', async () => {
    const m = await mk()
    for (let i = 0; i < 30; i++) await m.decide('show_widget')
    const a = await m.decide('show_widget')
    const b = await m.decide('show_widget')
    const c = await m.decide('show_widget')
    expect(a).toMatchObject({ kind: 'fail', code: 'rate_limited' })
    expect((a as { closeView?: boolean }).closeView).toBeUndefined()
    expect((b as { closeView?: boolean }).closeView).toBeUndefined()
    expect((c as { closeView?: boolean }).closeView).toBe(true)
  })
})
