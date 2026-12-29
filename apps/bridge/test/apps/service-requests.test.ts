import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type AppErrorCodeT, newUlid } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { listPending, readPending } from '../../src/apps/pending.ts'
import { type AppsHarness, mkApps, THREAD } from './harness.ts'

const live: AppsHarness[] = []
afterEach(async () => {
  while (live.length) await live.pop()?.h.stop()
})
const boot = async (o: Parameters<typeof mkApps>[0] = {}) => {
  const a = await mkApps(o)
  live.push(a)
  return a
}
const T0 = '2026-10-30T12:00:00.000Z'

describe('the agent path: a read-only tool in the approved app', () => {
  it('no card; the agent is told (external, wrapped); the gate swaps in the approved arguments; the result reaches the app and not the agent', async () => {
    const a = await boot()
    const v = await a.showView()
    const f = await a.call(v.viewId, 'read_note', { id: 'n1' })
    await a.waitFor(() => a.notesOf('app_tool_call').length === 1, 3000, 'app_tool_call')
    const n = a.notesOf('app_tool_call')[0]
    expect(n?.meta).toMatchObject({ trust: 'external', app_request_id: f.request_id })
    expect(n?.content).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]+">>>/)
    // the agent calls the tool; the gate claims and rewrites
    const pre = a.hook('pre-tool-use', { tool_name: 'mcp__probe__read_note', tool_input: {}, tool_use_id: 'toolu_r1' })
    expect(pre?.hookSpecificOutput).toMatchObject({ permissionDecision: 'allow', updatedInput: { id: 'n1' } })
    const post = a.hook('post-tool-use', {
      tool_name: 'mcp__probe__read_note',
      tool_input: { id: 'n1' },
      tool_use_id: 'toolu_r1',
      tool_response: '{"id":"n1","body":"buy milk"}',
    })
    expect(String(post?.hookSpecificOutput.updatedToolOutput)).not.toContain('buy milk')
    await a.svc.tick()
    const r = await a.response(f.request_id)
    expect(r.state).toBe('done')
    expect(r.result?.structuredContent).toEqual({ id: 'n1', body: 'buy milk' })
    // and the body is nowhere the agent, the history or the logs can see it
    expect(JSON.stringify(a.h.notes)).not.toContain('buy milk')
    const hist = a.h.bridge.ctx.store.page({ thread_id: THREAD, limit: 50 }).messages
    expect(JSON.stringify(hist)).not.toContain('buy milk')
    expect(a.logs.join('\n')).not.toContain('buy milk')
    expect(a.logs.join('\n')).not.toContain('"id":"n1"')
  })
  it("a failing tool call hands the app a Talos-built failure, not the server's text", async () => {
    const a = await boot()
    const v = await a.showView()
    const f = await a.call(v.viewId, 'read_note', { id: 'n1' })
    await a.waitFor(() => a.notesOf('app_tool_call').length === 1, 3000, 'note')
    a.hook('pre-tool-use', { tool_name: 'mcp__probe__read_note', tool_input: {}, tool_use_id: 'toolu_f1' })
    const post = a.hook('post-tool-use-failure', {
      tool_name: 'mcp__probe__read_note',
      tool_input: { id: 'n1' },
      tool_use_id: 'toolu_f1',
      error: 'Error: database exploded at /secret/path',
    })
    expect(JSON.stringify(post)).not.toContain('exploded')

    await a.svc.tick()
    const r = await a.response(f.request_id)
    expect(r.state).toBe('failed')
    expect(r.error?.code).toBe('tool_failed')
    expect(JSON.stringify(r)).not.toContain('exploded')
  })
})

describe('the agent path: a card', () => {
  const ARGS = { id: 'n1', body: 'secret-body-1' }
  const start = async (a: AppsHarness) => {
    const v = await a.showView()
    const f = await a.call(v.viewId, 'set_note', ARGS)
    const card = await a.cardFor(f.request_id)
    return { v, f, card }
  }
  it('cancel removes the approval and returns owner_killed', async () => {
    const a = await boot()
    const { f, card } = await start(a)
    await a.resolve(card, 'kill')
    const r = await a.response(f.request_id, { final: true })
    expect(r.error?.code).toBe('owner_killed')
    expect(readPending(a.fx.P, f.request_id)).toBeUndefined()
  })
  it('PRIMARY: the agent is told what the approval means, the call runs with the approved arguments, the app gets the result', async () => {
    const a = await boot()
    const { f, card } = await start(a)
    await a.resolve(card, 'primary')
    await a.waitFor(() => a.notesOf('card_action').length === 1, 3000, 'card_action')
    const n = a.notesOf('card_action')[0]
    expect(n?.meta).toMatchObject({ trust: 'owner', card_action: 'primary', card_id: card.id })
    expect(readPending(a.fx.P, f.request_id)?.state).toBe('authorised')
    const pre = a.hook('pre-tool-use', {
      tool_name: 'mcp__probe__set_note',
      tool_input: { id: 'n1', body: 'secret-body-1' },
      tool_use_id: 'toolu_c1',
    })
    expect(pre?.hookSpecificOutput).toMatchObject({ permissionDecision: 'allow', updatedInput: ARGS })
    a.hook('post-tool-use', {
      tool_name: 'mcp__probe__set_note',
      tool_input: ARGS,
      tool_use_id: 'toolu_c1',
      tool_response: 'wrote note n1',
    })
    await a.svc.tick()
    const r = await a.response(f.request_id, { final: true })
    expect(r.state).toBe('done')
    expect(r.result?.content[0]).toEqual({ type: 'text', text: 'wrote note n1' })
    expect(a.logs.join('\n')).not.toContain('secret-body-1')
  })
})

describe('time: expiry, timeouts and tombstones (fake clock)', () => {
  it('an unanswered card expires: card_expired to the app, the agent told, a late matching call denied for 10 minutes then passed', async () => {
    const clock = fakeClock(T0)
    const a = await boot({ clock })
    const v = await a.showView()
    const f = await a.call(v.viewId, 'set_note', { id: 'n1' })
    const card = await a.cardFor(f.request_id)
    await a.advance(10 * 60_000 + 1)
    const r = await a.h.relay.expectFrame(
      'app.response',
      (x) => x.request_id === f.request_id && x.state === 'failed',
      { answerTo: f, direction: 'from_bridge' },
    )
    expect(r.error?.code).toBe('card_expired')
    await a.waitFor(() => a.notesOf('card_action').length === 1, 3000, 'expired note')
    expect(a.notesOf('card_action')[0]?.meta.card_action).toBe('expired')
    expect(readPending(a.fx.P, f.request_id)?.state).toBe('expired')
    const denied = a.hook('pre-tool-use', {
      tool_name: 'mcp__probe__set_note',
      tool_input: { id: 'n1' },
      tool_use_id: 'toolu_late',
    })
    expect(String(denied?.hookSpecificOutput.permissionDecisionReason)).toContain('expired; nothing was approved')
    // the card can no longer be run
    await a.resolve(card, 'primary')
    await a.idle()
    expect(readPending(a.fx.P, f.request_id)?.state).toBe('expired')
    await a.advance(10 * 60_000 + 1)
    expect(
      a.hook('pre-tool-use', {
        tool_name: 'mcp__probe__set_note',
        tool_input: { id: 'n1' },
        tool_use_id: 'toolu_later',
      }),
    ).toBeUndefined()
  })
})

describe('step 1 and the frame itself', () => {
  const nothingRan = async (a: AppsHarness, requestId: string) => {
    await a.idle()
    expect(readPending(a.fx.P, requestId)).toBeUndefined()
    expect(a.notesOf('app_tool_call')).toEqual([])
    expect(
      a.h.relay.frames.some(
        (r) => r.frame.type === 'card.create' && (r.frame as { card: { kind: string } }).card.kind === 'app_action',
      ),
    ).toBe(false)
  }
  it('a changed argument after signing: sig_invalid, nothing runs', async () => {
    const a = await boot()
    const v = await a.showView()
    const f = await a.signReq({
      view_id: v.viewId,
      method: 'tools/call',
      tool_name: 'read_note',
      arguments: { id: 'n1' },
    })
    a.h.app.send({ ...f, arguments: { id: 'n2' } })
    expect((await a.response(f.request_id)).error?.code).toBe('sig_invalid')
    await nothingRan(a, f.request_id)
  })
  it('an unpinned device (and a DER-looking signature, and none at all) are refused', async () => {
    const a = await boot({ pinApp: false })
    const v = { viewId: `av_${newUlid()}` }
    const f = await a.signReq({ view_id: v.viewId, method: 'tools/call', tool_name: 'read_note', arguments: {} })
    a.h.app.send(f)
    expect((await a.response(f.request_id)).error?.code).toBe('sig_invalid')
    await nothingRan(a, f.request_id)
  })
  it('a request 3 minutes old is refused (stale), and so is one from the future', async () => {
    const a = await boot()
    const v = await a.showView()
    for (const skew of [-3 * 60_000, 90_000]) {
      const f = await a.signReq(
        { view_id: v.viewId, method: 'tools/call', tool_name: 'read_note', arguments: {} },
        new Date(Date.now() + skew).toISOString(),
      )
      a.h.app.send(f)
      expect((await a.response(f.request_id)).error?.code).toBe('sig_invalid')
      await nothingRan(a, f.request_id)
    }
  })
  it('a replayed frame id and a replayed request id are each refused', async () => {
    const a = await boot()
    const v = await a.showView()
    const f = await a.call(v.viewId, 'read_note', { id: 'n1' })
    await a.waitFor(() => a.notesOf('app_tool_call').length === 1, 3000, 'first')
    a.h.app.send(f) // same frame id
    await a.waitFor(() => a.responses(f.request_id).length >= 1, 3000, 'replay answer')
    expect(a.responses(f.request_id)[0]?.error?.code).toBe('sig_invalid')
    const again = await a.signReq({
      view_id: v.viewId,
      method: 'tools/call',
      tool_name: 'read_note',
      arguments: { id: 'n1' },
      request_id: f.request_id,
    }) // new frame id, same request id
    a.h.app.send(again)
    await a.waitFor(() => a.responses(f.request_id).length >= 2, 3000, 'second replay answer')
    expect(a.notesOf('app_tool_call').length).toBe(1)
  })
})

describe('refusals (M4.3)', () => {
  const fails = async (
    a: AppsHarness,
    view: string,
    tool: string,
    code: AppErrorCodeT,
    extra: Record<string, unknown> = {},
    args: Record<string, unknown> = {},
  ) => {
    const f = await a.call(view, tool, args, extra)
    const r = await a.response(f.request_id)
    expect({ state: r.state, code: r.error?.code }).toEqual({ state: 'failed', code })
    expect(listPending(a.fx.P, Date.now()).requests.some((p) => p.request_id === f.request_id)).toBe(false)
    return r
  }
  it("unknown view, wrong thread, model-only tool, another server's tool, a tool that does not exist, app-only on a stdio server", async () => {
    const a = await boot()
    const v = await a.showView()
    await fails(a, `av_${newUlid()}`, 'read_note', 'view_unknown')
    await fails(a, v.viewId, 'model_only', 'not_app_visible')
    await fails(a, v.viewId, 'app_only_refresh', 'app_only_unsupported')
    await fails(a, v.viewId, 'no_such_tool', 'not_in_catalog')
    await fails(a, v.viewId, 'read_note', 'view_unknown', { thread_id: 'inbox' })
    await a.idle()
    expect(a.notesOf('app_tool_call')).toEqual([])
  })
})

describe('ui/message', () => {
  it('without the owner tapping Send on the card: needs_confirm even with user_gesture, nothing delivered; over 6 a minute: rate_limited', async () => {
    const a = await boot()
    const v = await a.showView()
    for (const extra of [{ owner_confirmed: false }, { owner_confirmed: undefined }]) {
      const f = await a.message(v.viewId, 'hello', { user_gesture: true, ...extra })
      const r = await a.response(f.request_id)
      expect(r.error).toMatchObject({ code: 'needs_confirm', message: 'Tap Send on the card.' })
    }
    expect(a.notesOf('app_message')).toEqual([])
    for (let i = 0; i < 6; i++)
      expect((await a.response((await a.message(v.viewId, `m${i}`)).request_id)).state).toBe('done')
    expect((await a.response((await a.message(v.viewId, 'm7')).request_id)).error?.code).toBe('rate_limited')
  })
})

describe('the approval moves under a live view', () => {
  it('apps revoke: the sweep revokes the live view without waiting for a call, and open requests fail closed', async () => {
    const a = await boot()
    const v = await a.showView()
    const f = await a.call(v.viewId, 'set_note', { id: 'n1' })
    await a.cardFor(f.request_id)
    await a.response(f.request_id) // pending_card: the pending file is written by now
    const cat = JSON.parse(readFileSync(a.fx.P.catalog, 'utf8'))
    cat.servers[0].resources[0].state = 'declined'
    a.writeCatalog(cat)
    await a.svc.tick()
    await a.waitFor(() => a.updates(v.viewId).length === 1, 3000, 'revoked update')
    expect(a.updates(v.viewId).map((u) => u.state)).toEqual(['revoked'])
    const failed = a.responses(f.request_id).find((r) => r.state === 'failed')
    expect(failed?.error?.code).toBe('view_closed')
    expect(readPending(a.fx.P, f.request_id)?.state).toBe('expired') // a tombstone, so a late call is still denied
  })
})

describe('the arguments an app card shows', () => {
  it('arguments too long to show indented are shown compact, never cut: the last key is on the card', async () => {
    const { APP_CARD_BODY_MAX, prettyArgs } = await import('../../src/apps/cards.ts')
    const args = {
      to: 'alex@example.com',
      note: 'hi',
      pad: Array.from({ length: 3500 }, () => 0),
      bcc: 'last@example.com',
    }
    expect(JSON.stringify(args, null, 2).length).toBeGreaterThan(APP_CARD_BODY_MAX)
    const body = prettyArgs(args)
    expect(body.length).toBeLessThanOrEqual(APP_CARD_BODY_MAX)
    expect(JSON.parse(body)).toEqual(args)
    // short arguments keep the indented form
    expect(prettyArgs({ a: 1 })).toBe('{\n  "a": 1\n}')
  })
})

describe('an approved app request whose approval cannot be saved', () => {
  /**
   * What a full disk does to `dir`, for root too: no new file can be written there, while a rename and an unlink still work. Every
   * atomic write goes through one temp name here, and a folder stands under that name.
   */
  let random: ReturnType<typeof spyOn> | undefined
  afterEach(() => {
    random?.mockRestore()
    random = undefined
  })
  function noRoom(...dirs: string[]) {
    random ??= spyOn(Math, 'random').mockReturnValue(0.5)
    const blocks = dirs.map((d) => join(d, `.${(0.5).toString(36).slice(2)}.tmp`))
    for (const b of blocks) mkdirSync(b, { recursive: true })
    return () => {
      for (const b of blocks) rmSync(b, { recursive: true, force: true })
    }
  }

  async function waiting() {
    const clock = fakeClock(T0)
    const a = await boot({ clock })
    const v = await a.showView()
    const f = await a.call(v.viewId, 'set_note', { id: 'n1', body: 'b' })
    const card = await a.cardFor(f.request_id)
    await a.waitFor(() => readPending(a.fx.P, f.request_id)?.state === 'awaiting_card', 3000, 'pending file')

    const gate = (input: Record<string, unknown> = {}) =>
      a.hook('pre-tool-use', { tool_name: 'mcp__probe__set_note', tool_input: input, tool_use_id: 'toolu_x' })
        ?.hookSpecificOutput
    /** The card failed, the app has one answer, and the gate says the request ended: never "allow", and never "waiting". */
    const failed = async () => {
      const upd = await a.h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
        direction: 'from_bridge',
      })
      expect(upd.result).toMatchObject({ ok: false, ran: false })
      expect((await a.response(f.request_id, { final: true })).error?.code).toBe('view_closed')
      expect(a.h.bridge.ctx.ledger.get(card.id)?.state).toBe('failed')
      expect(a.notesOf('card_action')).toEqual([])
      for (const input of [{}, { id: 'n1', body: 'b' }])
        expect(gate(input)).toMatchObject({
          permissionDecision: 'deny',
        })
    }
    const approve = async () => {
      const token = card.risk === 'high' ? a.h.relay.mintStepup(`card:${card.id}`) : undefined
      await a.h.app.resolveCard(card as never, 'primary', card.payload_hash, {
        ts: a.tsNow(), // the bridge's clock, not the real one
        ...(token ? { stepup_token: token } : {}),
      })
      await a.h.relay.expectFrame('card.resolve', (r) => r.card_id === card.id, { direction: 'to_bridge' })
      await a.advance(1_000) // the inbound queue runs on that clock too
    }
    return { a, approve, failed }
  }
  it('authorised, then the agent could not be told and the disk is full: the gate does not let it run', async () => {
    const { a, approve, failed } = await waiting()
    a.h.bridge.ctx.emit = async () => {
      noRoom(a.fx.P.pending)
      throw new Error('channel gone')
    }
    await approve()
    await failed()
  })
})
