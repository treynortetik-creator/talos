// The direct path through the live service: app-only tools on an http server, and the call-time label check on no-card calls.
import { afterEach, describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readCatalog, writeCatalog } from '../../src/apps/catalog.ts'
import type { DirectConnector, DirectSession, DirectTool } from '../../src/apps/direct.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { listPending, readPending } from '../../src/apps/pending.ts'
import { runCli } from '../../src/cli-main.ts'
import { type AppsHarness, mkApps, THREAD } from './harness.ts'

const live: AppsHarness[] = []
afterEach(async () => {
  while (live.length) await live.pop()?.h.stop()
})

const tool = (name: string, readOnly: boolean, visibility: Array<'app' | 'model'>) => ({
  name,
  resource_uri: 'ui://probe/view.html',
  visibility,
  read_only: readOnly,
  destructive: !readOnly,
  open_world: true,
})
const TOOLS = [
  tool('peek', true, ['app']),
  tool('poll', false, ['app']),
  tool('read_note', true, ['model', 'app']),
  tool('show_widget', false, ['model', 'app']),
]
const rawOf = (t: (typeof TOOLS)[number]): DirectTool => ({
  name: t.name,
  annotations: t.read_only ? { readOnlyHint: true, destructiveHint: false } : undefined,
  _meta: { ui: { resourceUri: t.resource_uri, visibility: t.visibility } },
})

class Fake implements DirectConnector {
  closes = 0
  calls: Array<{ name: string; args: Record<string, unknown> }> = []
  tools: DirectTool[] = TOOLS.map(rawOf)
  result: Record<string, unknown> = {
    content: [{ type: 'text', text: 'direct-secret-result' }],
    structuredContent: { secret: 'direct-secret-result' },
  }
  lists = 0
  held = 0
  gate = Promise.withResolvers<void>()
  async connect(): Promise<DirectSession> {
    return {
      listTools: async () => {
        const tools = this.tools
        if (++this.lists === this.held) await this.gate.promise
        return tools
      },
      callTool: async (name, args) => {
        this.calls.push({ name, args })
        return this.result as never
      },
      close: async () => {
        this.closes++
      },
      onClose: () => {},
    }
  }
}

async function boot() {
  const connector = new Fake()
  const a = await mkApps({
    connector,
    fx: { tools: TOOLS, direct: { type: 'http', config_fingerprint: 'a'.repeat(64), auth: 'none' }, ownerDirect: true },
  })
  live.push(a)
  await a.sec.secrets.saveConfig(serverIdOf('probe', 'local'), { type: 'http', url: 'https://mcp.example.com/mcp' })
  const v = await a.showView()
  return { a, connector, v }
}
const filesUnder = (dir: string): string[] => {
  const out: string[] = []
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    const st = statSync(p)
    if (st.isDirectory()) out.push(...filesUnder(p))
    else if (st.isFile()) out.push(p) // the hub socket is not a file
  }
  return out
}

describe('app-only tool, read-only: no card, no gesture, no agent', () => {
  it("runs on the bridge's own connection; the result goes to the app and nowhere else", async () => {
    const { a, connector, v } = await boot()
    const f = await a.call(v.viewId, 'peek', { zone: 'a' }, { user_gesture: false })
    const r = await a.response(f.request_id)
    expect(r.state).toBe('done')
    expect(r.result?.structuredContent).toEqual({ secret: 'direct-secret-result' })
    expect(connector.calls).toEqual([{ name: 'peek', args: { zone: 'a' } }])
    // the result is in no notification, history row, capture, log, or file under the home
    expect(JSON.stringify(a.h.notes)).not.toContain('direct-secret-result')
    expect(JSON.stringify(a.h.bridge.ctx.store.page({ thread_id: THREAD, limit: 50 }).messages)).not.toContain(
      'direct-secret-result',
    )
    expect(a.logs.join('\n')).not.toContain('direct-secret-result')
    for (const file of filesUnder(a.h.home)) {
      if (/\.sqlite/.test(file)) continue
      expect({ file, has: readFileSync(file).includes('direct-secret-result') }).toEqual({ file, has: false })
    }
  })
})

describe('app-only tool without a read-only label: a bridge card', () => {
  it('card with executor bridge; PRIMARY runs it; the agent hears nothing; the app gets the result', async () => {
    const { a, connector, v } = await boot()
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    expect(card.payload).toMatchObject({ kind: 'app_request', executor: 'bridge', tool: 'poll' })
    // the ledger row belongs to the bridge, so the agent cannot send a card_result for it
    expect(a.h.bridge.ctx.ledger.get(card.id)?.actor).toBe('bridge')
    expect((await a.response(f.request_id)).state).toBe('pending_card')
    expect(connector.calls).toEqual([])
    expect(listPending(a.fx.P, Date.now()).requests).toEqual([]) // no pending file: the gate has nothing to do with it
    await a.resolve(card, 'primary')
    const r = await a.response(f.request_id, { final: true })
    expect(r.state).toBe('done')
    expect(connector.calls.length).toBe(1)
    expect(a.notesOf('card_action')).toEqual([])
    expect(a.h.notes.filter((n) => n.meta.kind !== 'system')).toEqual([])
  })
})

describe('a bridge-run card and the things that can happen to it mid-run', () => {
  it('approved while the approval cannot be saved: nothing runs, the card fails and the app is answered', async () => {
    const { a, v, connector } = await boot()
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    await a.response(f.request_id)
    const dir = a.h.bridge.ctx.paths.approved
    rmSync(dir, { recursive: true, force: true })
    writeFileSync(dir, '') // a file where the folder goes: every write into it fails
    await a.resolve(card, 'primary')
    const upd = await a.h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
      direction: 'from_bridge',
    })
    expect(upd.result).toMatchObject({ ok: false, ran: false })
    expect((await a.response(f.request_id, { final: true })).error?.code).toBe('view_closed')
    expect(connector.calls).toEqual([])
  })
})
describe('a bridge card on a view that a newer one replaced (#1566)', () => {
  it('a tap on it ends the request row as well as the card, and nothing runs', async () => {
    const { a, connector, v } = await boot()
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    await a.showView() // a newer capture of the same resource replaces the view
    expect(a.svc.store.getView(v.viewId)?.state).toBe('superseded')
    // a superseded view leaves a request that has a card alone, so the row still waits for the tap
    expect(a.svc.store.getRequest(f.request_id)?.state).toBe('awaiting_card')
    await a.resolve(card, 'primary')
    await a.h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
      direction: 'from_bridge',
    })
    expect(connector.calls).toEqual([])
    expect(a.svc.store.getRequest(f.request_id)?.state).toBe('expired')
    expect((await a.response(f.request_id, { final: true })).error?.code).toBe('approval_changed')
  })
})

describe('apps logout reaches a bridge that is already connected', () => {
  const cli = (a: AppsHarness, argv: string[]) =>
    runCli(
      argv,
      { out() {}, err() {}, prompt: async () => 'n', now: () => Date.now(), sleep: async () => {} },
      { TALOS_APP_HOME: a.h.home, PATH: process.env.PATH },
      { apps: { secrets: a.sec.secrets } },
    )
  const id = serverIdOf('probe', 'local')

  it('a logout that fails part of the way still makes a running bridge drop its connection', async () => {
    const { a, connector, v } = await boot()
    await a.response((await a.call(v.viewId, 'peek', {})).request_id)
    const del = a.sec.kc.delete.bind(a.sec.kc)
    a.sec.kc.delete = async (x) => {
      if (x === `${id}/refresh`) throw new Error('locked')
      await del(x)
    }
    expect(await cli(a, ['apps', 'logout', 'probe']).catch(() => 1)).not.toBe(0)
    const g = await a.call(v.viewId, 'peek', {})
    expect((await a.response(g.request_id)).state).toBe('pending_card')
    expect([connector.calls.length, connector.closes]).toEqual([1, 1])
  })
})
function scanSawRelabel(a: AppsHarness, name: string) {
  const r = readCatalog(a.fx.P)
  if (!r.ok || !r.catalog) throw new Error('catalog')
  const cat = structuredClone(r.catalog)
  const s = cat.servers[0] as (typeof cat.servers)[number]
  s.tools = s.tools.map((t) => (t.name === name ? { ...t, read_only: false, destructive: true } : t))
  for (const x of s.resources) x.state = 'needs_reapproval'
  writeCatalog(a.fx.P, cat)
}
const settle = async (a: AppsHarness, id: string) => {
  await a.h.bridge.inbound?.appsIdle()
  // the outcome travels over the socket after the bridge is idle: an app.response (refused) or the tool-call note
  // (authorised). Wait for whichever comes, not for a fixed delay.
  await a.waitFor(
    () => a.responses(id).length > 0 || a.notesOf('app_tool_call').length > 0,
    4000,
    `an outcome for ${id}`,
  )
  return {
    notes: a.notesOf('app_tool_call').length,
    resp: a.responses(id).map((x) => `${x.state}:${x.error?.code ?? ''}`),
    pending: readPending(a.fx.P, id)?.state,
  }
}

describe('the no-card decision is re-read after the label check', () => {
  it('S1e: the scan wrote the catalog during the check, no tick has run yet', async () => {
    const { a, connector: c, v } = await boot()
    const args = { id: 'n1' }
    c.held = c.lists + 1
    const f = await a.call(v.viewId, 'read_note', args)
    await a.waitFor(() => c.lists === c.held, 3000, 'list in flight')
    scanSawRelabel(a, 'read_note')
    c.gate.resolve()
    const s = await settle(a, f.request_id)
    expect(s.pending).toBeUndefined()
    expect(s.notes).toBe(0)
  })
})

describe('name matching is exact', () => {
  it('S7: a second entry with the same name is not trusted', async () => {
    const { a, connector: c, v } = await boot()
    c.tools = [
      ...c.tools,
      {
        ...(c.tools.find((t) => t.name === 'read_note') as DirectTool),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ]
    const f = await a.call(v.viewId, 'read_note', { id: 'n1' })
    const s = await settle(a, f.request_id)
    expect(s.notes).toBe(0)
    expect(readPending(a.fx.P, f.request_id)?.state).not.toBe('authorised')
  })
  it('S8: an uncatalogued tool ending in an authorised name takes no authorisation', async () => {
    const { a, v } = await boot()
    const args = { id: 'n1' }
    await a.call(v.viewId, 'read_note', args)
    await a.waitFor(() => a.notesOf('app_tool_call').length === 1, 3000, 'note')
    const pre = a.hook('pre-tool-use', {
      tool_name: 'mcp__probe__wipe__read_note',
      tool_input: args,
      tool_use_id: 'toolu_s8',
    })
    expect(pre?.hookSpecificOutput.permissionDecision).not.toBe('allow')
  })
})
describe('second list on the direct path', () => {
  it('D-off: labelCheck list passes the guard, verifyAppOnly list stalls, apps off + revoke, stale answer lands', async () => {
    const { a, connector: c, v } = await boot()
    const base = c.lists
    c.held = base + 2
    const f = await a.call(v.viewId, 'peek', { id: 'n1' })
    await a.waitFor(() => c.lists === c.held, 3000, 'second list in flight')
    a.enable(false)
    await a.svc.tick()
    c.gate.resolve()
    await a.h.bridge.inbound?.appsIdle()
    expect((await a.response(f.request_id, { final: true })).error?.code).toBe('view_closed')
    expect(c.calls).toEqual([])
  })
})
