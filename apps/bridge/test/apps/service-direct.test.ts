// The direct path through the live service: app-only tools on an http server, and the call-time label check on no-card calls.
import { afterEach, describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { readCatalog } from '../../src/apps/catalog.ts'
import {
  DirectAuthError,
  type DirectConfigT,
  type DirectConnector,
  type DirectSession,
  DirectTimeoutError,
  DirectTooLargeError,
  type DirectTool,
  DirectUnavailableError,
} from '../../src/apps/direct.ts'
import { TalosOAuthProvider } from '../../src/apps/direct-oauth.ts'
import { serverIdOf } from '../../src/apps/keychain.ts'
import { listPending } from '../../src/apps/pending.ts'
import { runCli } from '../../src/cli-main.ts'
import { ScheduleService } from '../../src/schedules/service.ts'
import { type AppsHarness, mkApps, THREAD } from './harness.ts'

const live: AppsHarness[] = []
afterEach(async () => {
  while (live.length) await live.pop()?.h.stop()
})
const T0 = '2026-10-30T12:00:00.000Z'

const TOOLS = [
  {
    name: 'peek',
    resource_uri: 'ui://probe/view.html',
    visibility: ['app'] as Array<'app'>,
    read_only: true,
    destructive: false,
    open_world: true,
  },
  {
    name: 'poll',
    resource_uri: 'ui://probe/view.html',
    visibility: ['app'] as Array<'app'>,
    read_only: false,
    destructive: true,
    open_world: true,
  },
  {
    name: 'read_note',
    resource_uri: 'ui://probe/view.html',
    visibility: ['model', 'app'] as Array<'model' | 'app'>,
    read_only: true,
    destructive: false,
    open_world: true,
  },
  {
    name: 'show_widget',
    resource_uri: 'ui://probe/view.html',
    visibility: ['model', 'app'] as Array<'model' | 'app'>,
    read_only: false,
    destructive: true,
    open_world: true,
  },
]
const rawOf = (t: (typeof TOOLS)[number]): DirectTool => ({
  name: t.name,
  annotations: t.read_only ? { readOnlyHint: true, destructiveHint: false } : undefined,
  _meta: { ui: { resourceUri: t.resource_uri, visibility: t.visibility } },
})

class Fake implements DirectConnector {
  connects = 0
  closes = 0
  calls: Array<{ name: string; args: Record<string, unknown> }> = []
  tools: DirectTool[] = TOOLS.map(rawOf)
  result: Record<string, unknown> = {
    content: [{ type: 'text', text: 'direct-secret-result' }],
    structuredContent: { secret: 'direct-secret-result' },
  }
  callError: Error | undefined
  connectError: Error | undefined
  gate: Promise<void> | undefined
  /** Runs as the server answers a list: something that happens between the list and the call. */
  onList: (() => void) | undefined
  async connect(_c: DirectConfigT): Promise<DirectSession> {
    if (this.connectError) throw this.connectError
    this.connects++
    return {
      listTools: async () => {
        const tools = this.tools
        this.onList?.()
        return tools
      },
      callTool: async (name, args) => {
        this.calls.push({ name, args })
        if (this.gate) await this.gate
        if (this.callError) throw this.callError
        return this.result as never
      },
      close: async () => {
        this.closes++
      },
      onClose: () => {},
    }
  }
}

async function boot(
  o: {
    connector?: Fake
    clock?: ReturnType<typeof fakeClock>
    direct?: 'http' | 'stdio' | 'unsupported'
    ownerDirect?: boolean
    keychain?: boolean
    strict?: boolean
  } = {},
) {
  const connector = o.connector ?? new Fake()
  const type = o.direct ?? 'http'
  const a = await mkApps({
    connector,
    ...(o.clock ? { clock: o.clock } : {}),
    fx: {
      tools: TOOLS,
      direct: { type, config_fingerprint: 'a'.repeat(64), auth: 'none' },
      ownerDirect: o.ownerDirect ?? type === 'http',
      ...(o.strict ? { strict: true } : {}),
    },
  })
  live.push(a)
  if (o.keychain !== false)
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
    const notesBefore = a.h.notes.length
    const f = await a.call(v.viewId, 'peek', { zone: 'a' }, { user_gesture: false })
    const r = await a.response(f.request_id)
    expect(r.state).toBe('done')
    expect(r.result?.structuredContent).toEqual({ secret: 'direct-secret-result' })
    expect(connector.calls).toEqual([{ name: 'peek', args: { zone: 'a' } }])
    expect(a.h.notes.length).toBe(notesBefore) // the agent heard nothing
    expect(
      a.h.relay.frames.some(
        (x) => x.frame.type === 'card.create' && (x.frame as { card: { kind: string } }).card.kind === 'app_action',
      ),
    ).toBe(false)
    expect(listPending(a.fx.P, Date.now()).requests).toEqual([])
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
  it('card with executor bridge; PRIMARY runs it; the agent hears nothing; card.update says Done; three waiting then too_many_pending', async () => {
    const { a, connector, v } = await boot()
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    expect(card.payload).toMatchObject({ kind: 'app_request', executor: 'bridge', tool: 'poll' })
    // the ledger row belongs to the bridge, so the agent cannot send a card_result for it
    expect(a.h.bridge.ctx.ledger.get(card.id)?.actor).toBe('bridge')
    expect(
      (await a.h.bridge.callTool('card_result', { card_id: card.id, ok: true, text: 'x' })).content[0]?.text,
    ).toContain('the bridge reports its result')
    expect((await a.response(f.request_id)).state).toBe('pending_card')
    expect(connector.calls).toEqual([])
    expect(listPending(a.fx.P, Date.now()).requests).toEqual([]) // no pending file: the gate has nothing to do with it
    await a.resolve(card, 'primary')
    const r = await a.response(f.request_id, { final: true })
    expect(r.state).toBe('done')
    expect(connector.calls.length).toBe(1)
    await a.h.relay.expectFrame(
      'card.update',
      (u) => u.card_id === card.id && u.state === 'done' && u.result?.text === 'Done',
      { direction: 'from_bridge' },
    )
    expect(a.notesOf('card_action')).toEqual([])
    expect(a.h.notes.filter((n) => n.meta.kind !== 'system')).toEqual([])
    // the next polls each ask again, and after three waiting the view is told
    for (let i = 0; i < 3; i++) await a.cardFor((await a.call(v.viewId, 'poll', {})).request_id)
    const g = await a.call(v.viewId, 'poll', {})
    expect((await a.response(g.request_id, { final: true })).error?.code).toBe('too_many_pending')
  })
  it.each([
    ['timeout', new DirectTimeoutError(), 'It may still have gone through'],
    ['too_large', new DirectTooLargeError(), 'It may have gone through'],
    ['direct_unavailable', new DirectUnavailableError('dropped'), 'It may still have gone through'],
  ])('%s does not claim that nothing happened', async (code, error, said) => {
    const connector = new Fake()
    connector.callError = error
    const { a, v } = await boot({ connector })
    const card = await a.cardFor((await a.call(v.viewId, 'poll', {})).request_id)
    await a.resolve(card, 'primary')
    await a.h.relay.expectFrame(
      'card.update',
      (u) => u.card_id === card.id && !!u.result?.text.includes(said) && !u.result.text.includes("didn't work"),
      { direction: 'from_bridge' },
    )
    expect(a.logs.join('\n')).toContain(code)
  })
  it('KILL: owner_killed, nothing called', async () => {
    const { a, connector, v } = await boot()
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    await a.resolve(card, 'kill')
    expect((await a.response(f.request_id, { final: true })).error?.code).toBe('owner_killed')
    expect(connector.calls).toEqual([])
    expect(a.notesOf('card_action')).toEqual([])
  })
})

describe('a bridge-run card and the things that can happen to it mid-run', () => {
  const gated = async () => {
    const connector = new Fake()
    let release = () => {}
    connector.gate = new Promise<void>((r) => {
      release = r
    })
    const { a, v } = await boot({ connector })
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    await a.response(f.request_id)
    return { a, connector, card, release }
  }
  const sweepStuck = (a: AppsHarness) =>
    // the schedules start-up sweep, run on the real ledger (it needs only ctx, now and iso)
    (ScheduleService.prototype as unknown as { failStuckCards(this: unknown): Promise<void> }).failStuckCards.call({
      stopped: false,
      ctx: a.h.bridge.ctx,
      now: () => Date.now(),
      iso: () => new Date().toISOString(),
    })

  it('the sweep still closes an approved card that nothing in this process is running (left by a restart)', async () => {
    const { a, card } = await gated()
    a.h.bridge.ctx.store.db.query("UPDATE cards SET state = 'resolved', resolution_json = ? WHERE id = ?").run(
      JSON.stringify({
        action: 'primary',
        at: new Date().toISOString(),
        edited: false,
        payload_hash: card.payload_hash,
      }),
      card.id,
    )
    await sweepStuck(a)
    expect(a.h.bridge.ctx.ledger.get(card.id)?.state).toBe('failed')
  })

  it('approved while the approval cannot be saved: nothing runs, the card fails and the app is answered', async () => {
    const connector = new Fake()
    const { a, v } = await boot({ connector })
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

  it('approved while Apps are off: nothing runs, and the card says Apps are off, not "this app changed"', async () => {
    const connector = new Fake()
    const { a, v } = await boot({ connector })
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    await a.response(f.request_id)
    a.flag.on = false
    await a.resolve(card, 'primary')
    const upd = await a.h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
      direction: 'from_bridge',
    })
    expect(upd.result).toMatchObject({ ok: false, ran: false })
    expect(upd.result?.text).toContain('Apps are turned off on this Mac')
    expect(upd.result?.text).not.toContain('changed')
    expect(connector.calls).toEqual([])
  })
})

describe('failures (M5.6 table)', () => {
  const run = async (o: Parameters<typeof boot>[0], tool = 'peek') => {
    const { a, connector, v } = await boot(o)
    return { a, connector, v, go: async () => a.response((await a.call(v.viewId, tool, {})).request_id) }
  }
  it('sign-in needed: direct_auth and one notice per server per day', async () => {
    const clock = fakeClock(T0)
    const connector = new Fake()
    connector.callError = new DirectAuthError('401')
    const { a, go } = await run({ connector, clock })
    expect((await go()).error?.code).toBe('direct_auth')
    expect((await go()).error?.code).toBe('direct_auth')
    const notices = () =>
      a.h.relay.frames.filter(
        (x) =>
          x.direction === 'from_bridge' &&
          x.frame.type === 'reply' &&
          /needs you to sign in again/.test((x.frame as { message?: { text?: string } }).message?.text ?? ''),
      ).length
    await a.waitFor(() => notices() === 1, 3000, 'one notice')
    await a.idle()
    expect(notices()).toBe(1)
    clock.set(Date.parse(T0) + 25 * 3600_000)
    const later = await a.showView() // the first view's 24 h are over; a new one, a day later
    const f2 = await a.call(later.viewId, 'peek', {})
    expect((await a.response(f2.request_id)).error?.code).toBe('direct_auth')
    await a.waitFor(() => notices() === 2, 3000, 'a second notice a day later')
  })
  it('a missing or locked Keychain is direct_auth when a card is approved (and the text names no secret); a no-card call falls back to the card first', async () => {
    const { a, v } = await boot({ keychain: false })
    const f = await a.call(v.viewId, 'poll', {})
    const card = await a.cardFor(f.request_id)
    await a.resolve(card, 'primary')
    const r = await a.response(f.request_id, { final: true })
    expect(r.error?.code).toBe('direct_auth')
    expect(JSON.stringify(r)).not.toContain('mcp.example.com')
    const g = await a.call(v.viewId, 'peek', {})
    expect((await a.cardFor(g.request_id)).warning).toContain("couldn't check")
  })
  it('a server error text never reaches the app through the failure message', async () => {
    const connector = new Fake()
    connector.callError = new Error('SQL error near password=hunter2 in /srv/db')
    const { go } = await run({ connector })
    const r = await go()
    expect(r.error).toEqual({ code: 'tool_failed', message: 'The tool call failed.' })
  })
  it("the server's tool list drifted at connect: approval_changed, no call, the catalog is marked, a notice says rescan", async () => {
    const connector = new Fake()
    const { a, v } = await boot({ connector })
    connector.tools = TOOLS.map((t) =>
      t.name === 'peek' ? { ...rawOf(t), annotations: { readOnlyHint: false } } : rawOf(t),
    )
    const f = await a.call(v.viewId, 'peek', {})
    expect((await a.response(f.request_id)).error?.code).toBe('approval_changed')
    expect(connector.calls).toEqual([])
    const cat = readCatalog(a.fx.P)
    expect(cat.ok && cat.catalog?.servers[0]?.resources[0]).toMatchObject({
      state: 'needs_reapproval',
      reapproval_diff: '`peek` is labelled differently than when you approved it',
    })
    await a.waitFor(() => a.updates(v.viewId).some((u) => u.state === 'revoked'), 3000, 'revoked')
    await a.h.relay.expectFrame(
      'reply',
      (m) =>
        m.message.author === 'system' &&
        m.message.text ===
          'Probe view changed what it says its actions do, so Talos closed it until you approve it again. Only you can do this.\nRun talos-app apps scan on the Mac.',
      { direction: 'from_bridge' },
    )
    const g = await a.call(v.viewId, 'peek', {})
    expect((await a.response(g.request_id)).error?.code).toBe('view_closed') // the views are revoked: refused until re-approved
  })
})

describe('the call-time label check on a no-card agent-path call (D3)', () => {
  it('relabelled to destructive with no rescan: approval_changed, the views are revoked, needs_reapproval, a thread notice, and the agent gets no app_tool_call', async () => {
    const connector = new Fake()
    const { a, v } = await boot({ connector })
    connector.tools = TOOLS.map((t) =>
      t.name === 'read_note' ? { ...rawOf(t), annotations: { readOnlyHint: true, destructiveHint: true } } : rawOf(t),
    )
    const f = await a.call(v.viewId, 'read_note', { id: 'n1' })
    expect((await a.response(f.request_id)).error?.code).toBe('approval_changed')
    await a.waitFor(() => a.updates(v.viewId).some((u) => u.state === 'revoked'), 3000, 'revoked')
    expect(a.notesOf('app_tool_call')).toEqual([])
    const cat = readCatalog(a.fx.P)
    expect(cat.ok && cat.catalog?.servers[0]?.resources[0]?.state).toBe('needs_reapproval')
    await a.h.relay.expectFrame(
      'reply',
      (m) => m.message.author === 'system' && /changed what it says its actions do/.test(m.message.text ?? ''),
      { direction: 'from_bridge' },
    )
  })
  it('the check cannot run: the call becomes a card whose warning says so', async () => {
    const connector = new Fake()
    connector.connectError = new DirectUnavailableError('down')
    const { a, v } = await boot({ connector })
    const f = await a.call(v.viewId, 'read_note', { id: 'n1' })
    const card = await a.cardFor(f.request_id)
    expect(card.warning).toBe(
      "Asked for by an app, not by you or Talos. Talos couldn't check this tool's current labels.",
    )
    expect(a.notesOf('app_tool_call')).toEqual([])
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
  it('the open connection is not used again: the next no-tap call asks with a card', async () => {
    const { a, connector, v } = await boot()
    const f = await a.call(v.viewId, 'peek', {})
    expect((await a.response(f.request_id)).state).toBe('done')
    expect(await cli(a, ['apps', 'logout', 'probe'])).toBe(0)
    const g = await a.call(v.viewId, 'peek', {})
    expect((await a.response(g.request_id)).state).toBe('pending_card')
    expect(connector.calls.length).toBe(1) // nothing ran on the signed-out connection
    expect(connector.closes).toBe(1)
  })
  it('a call the server already has is finished, then its connection closes and is not used again', async () => {
    const connector = new Fake()
    let release = () => {}
    connector.gate = new Promise<void>((r) => {
      release = r
    })
    const { a, v } = await boot({ connector })
    const f = await a.call(v.viewId, 'peek', {})
    await a.waitFor(() => connector.calls.length === 1, 3000, 'call started')
    expect(await cli(a, ['apps', 'logout', 'probe'])).toBe(0)
    const g = await a.call(v.viewId, 'peek', {})
    expect((await a.response(g.request_id)).state).toBe('pending_card')
    expect(connector.closes).toBe(0)
    release()
    expect((await a.response(f.request_id)).state).toBe('done')
    await a.waitFor(() => connector.closes === 1, 3000, 'closed once idle')
    expect(connector.calls.length).toBe(1)
  })
  it('a token refresh that finishes after the logout does not store the sign-in again', async () => {
    const { a } = await boot()
    const id = serverIdOf('probe', 'local')
    const old = { access_token: 'fake-old', token_type: 'Bearer', refresh_token: 'fake-refresh' }
    await a.sec.secrets.saveOauth(id, { tokens: old })
    const provider = new TalosOAuthProvider(a.sec.secrets, id, 'http://127.0.0.1/callback')
    expect(await provider.tokens()).toEqual(old)
    expect(await cli(a, ['apps', 'logout', 'probe'])).toBe(0)
    await provider.saveTokens({ ...old, access_token: 'fake-new' }).catch(() => {})
    expect(await a.sec.secrets.loadOauth(id)).toBeUndefined()
  })

  /** A sign-in server that hands out one token for a refresh and one for any code. `onToken` runs before it answers. */
  const signInServer = (onToken: () => Promise<unknown> = async () => {}) => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url)
        const origin = u.origin
        if (u.pathname.startsWith('/.well-known/oauth-protected-resource'))
          return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
        if (u.pathname.startsWith('/.well-known/oauth-authorization-server'))
          return Response.json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          })
        if (u.pathname !== '/token') return new Response('', { status: 404 })
        await onToken()
        return Response.json({ access_token: 'fake-new', token_type: 'Bearer', refresh_token: 'fake-r2' })
      },
    })
    servers.push(server)
    return `${server.url.origin}/mcp`
  }
  const servers: Array<{ stop(force: boolean): unknown }> = []
  afterEach(() => {
    while (servers.length) servers.pop()?.stop(true)
  })
  const id = serverIdOf('probe', 'local')
  const signedIn = {
    tokens: { access_token: 'fake-old', token_type: 'Bearer', refresh_token: 'fake-r1' },
    client_info: { client_id: 'c1' },
  }
  const login = (a: AppsHarness, code: string | null) => {
    const err: string[] = []
    const run = runCli(
      ['apps', 'login', 'probe'],
      { out() {}, err: (l) => void err.push(l), prompt: async () => 'n', now: () => Date.now(), sleep: async () => {} },
      { TALOS_APP_HOME: a.h.home, PATH: process.env.PATH },
      {
        apps: {
          secrets: a.sec.secrets,
          listen: async () => ({ host: '127.0.0.1', port: 9, wait: async () => (code ? { code } : null), close() {} }),
        },
      },
    )
    return run.then((exit) => ({ exit, err: err.join('\n') }))
  }
  const secretsLeft = (a: AppsHarness) =>
    [...a.sec.kc.items].filter(([k, v]) => !k.endsWith('/hmac-key') || /fake-/.test(v))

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
  it('a logout that lands anywhere while apps login stores the new sign-in leaves nothing stored', async () => {
    for (const when of ['before', 'after', 'inside the logout'] as const) {
      const { a } = await boot()
      const { kc } = a.sec
      await a.sec.secrets.saveConfig(id, { type: 'http', url: signInServer() })
      await a.sec.secrets.saveOauth(id, { client_info: signedIn.client_info }) // no tokens: the page is needed
      const write = kc.write.bind(kc)
      const del = kc.delete.bind(kc)
      let once = true
      let logout: Promise<number> | undefined
      kc.write = async (account, value) => {
        if (!once || account !== `${id}/oauth`) return write(account, value)
        once = false
        if (when === 'inside the logout') {
          // the sign-in is written after the logout removed the old one and before it removes the settings
          const removed = Promise.withResolvers<void>()
          const go = Promise.withResolvers<void>()
          kc.delete = async (x) => {
            if (x === `${id}/config`) {
              removed.resolve()
              await go.promise
            }
            return del(x)
          }
          logout = cli(a, ['apps', 'logout', 'probe'])
          await removed.promise
          await write(account, value)
          setTimeout(go.resolve, 20) // apps login has had time to finish meanwhile
          return
        }
        if (when === 'before') logout = cli(a, ['apps', 'logout', 'probe'])
        await logout
        await write(account, value)
        if (when === 'after') logout = cli(a, ['apps', 'logout', 'probe'])
        await logout
      }
      await login(a, 'code-1')
      expect(await logout).toBe(0)
      expect([when, secretsLeft(a)]).toEqual([when, []])
    }
  })
})
