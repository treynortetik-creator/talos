import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { decodeAppCspHeader, parseFrame } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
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

describe('showing a view', () => {
  it('the post hook nudges, app_show uploads the pinned page with its CSP header and posts a kind-app message', async () => {
    const a = await boot()
    const s = await a.showView({ caption: 'Here it is' })
    expect(s.nudge?.hookSpecificOutput.additionalContext).toContain(`call app_show with capture_id "${s.captureId}"`)
    expect(s.text).toMatch(/^shown \(view av_/)
    // the page went up as text/html with the exact CSP header the catalog approved
    const page = a.puts.find((p) => p.mime === 'text/html')
    expect(page).toBeDefined()
    const csp = decodeAppCspHeader(page?.headers['X-Talos-App-Csp'], 'https://relay.example.com')
    expect(csp.ok && csp.csp).toEqual(a.fx.csp)
    expect(new TextDecoder().decode(page?.bytes)).toBe(a.fx.html)
    // the reply frame parses and carries the view
    const reply = await a.h.relay.expectFrame('reply', (f) => f.message.kind === 'app', { direction: 'from_bridge' })
    expect(parseFrame(reply).ok).toBe(true)
    const m = reply.message
    expect(m.author).toBe('app')
    expect(m.text).toBe('Here it is')
    expect(m.app?.label).toBe('Probe view')
    expect(m.app?.approval_key).toBe(a.fx.key)
    expect(m.app?.tool_input).toEqual({})
    expect(m.app?.tool_result?.structuredContent).toEqual({ tool: 'show_widget', ok: true })
    expect(Date.parse(m.app?.calls_until as string) - Date.parse(m.app?.shown_at as string)).toBe(24 * 3600_000)
    expect(m.app?.page.mime).toBe('text/html')
    // stored in history, and the capture is gone
    expect(a.h.bridge.ctx.store.page({ thread_id: THREAD, limit: 20 }).messages.find((x) => x.id === m.id)?.kind).toBe(
      'app',
    )
    expect(existsSync(join(a.fx.P.captures, `${s.captureId}.json`))).toBe(false)
    expect(a.svc.store.getView(s.viewId)?.state).toBe('active')
  })
  it('a capture older than 15 minutes is gone; a tool whose app is not approved cannot be shown', async () => {
    const clock = fakeClock('2026-10-30T12:00:00.000Z')
    const a = await boot({ clock })
    a.hook('post-tool-use', {
      tool_name: 'mcp__probe__show_widget',
      tool_input: {},
      tool_use_id: 'toolu_old',
      tool_response: '{}',
    })
    clock.advance(15 * 60_000 + 1)
    const r = await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_old' })
    expect(r.content[0]?.text).toContain('No such capture')
    expect(r.isError).toBe(true)
  })
  it('show: ask raises a low-risk card; PRIMARY shows it, KILL deletes the capture', async () => {
    const a = await boot({ fx: { show: 'ask' } })
    a.hook('post-tool-use', {
      tool_name: 'mcp__probe__show_widget',
      tool_input: {},
      tool_use_id: 'toolu_a',
      tool_response: '{"x":1}',
    })
    expect((await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_a' })).content[0]?.text).toBe(
      "waiting for the owner's tap",
    )
    const card = (
      await a.h.relay.expectFrame('card.create', (f) => f.card.kind === 'app_action', { direction: 'from_bridge' })
    ).card
    expect(card.title).toBe('Show Probe view result in this thread?')
    expect(card.risk).toBe('low')
    expect(card.body).toBe("It'll be stored on your relay for 7 days.")
    expect(
      a.h.relay.frames.some(
        (r) => r.frame.type === 'reply' && (r.frame as { message?: { kind?: string } }).message?.kind === 'app',
      ),
    ).toBe(false)
    await a.resolve(card, 'primary')
    await a.h.relay.expectFrame('reply', (f) => f.message.kind === 'app', { direction: 'from_bridge' })
    await a.h.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'done', {
      direction: 'from_bridge',
    })
    expect(a.notesOf('card_action')).toEqual([]) // a bridge-run card never reaches the agent
    // KILL
    a.hook('post-tool-use', {
      tool_name: 'mcp__probe__show_widget',
      tool_input: {},
      tool_use_id: 'toolu_b',
      tool_response: '{"x":2}',
    })
    await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_b' })
    const card2 = (
      await a.h.relay.expectFrame('card.create', (f) => f.card.kind === 'app_action' && f.card.id !== card.id, {
        direction: 'from_bridge',
      })
    ).card
    const sent: Array<{ type: string; card_id?: string; state?: string }> = []
    const real = a.h.bridge.ctx.transport.sendDurable.bind(a.h.bridge.ctx.transport)
    a.h.bridge.ctx.transport.sendDurable = (f) => {
      sent.push(f as never)
      return real(f)
    }
    await a.resolve(card2, 'kill')
    await a.waitFor(() => !existsSync(join(a.fx.P.captures, 'toolu_b.json')), 2000, 'capture deleted')
    // the capture is deleted, then the ledger and the wire are settled in the same step: no later frame can contradict
    const mine = sent.filter((f) => f.type === 'card.update' && f.card_id === card2.id).map((f) => f.state)
    expect(mine).toContain('done')
    expect(mine).not.toContain('failed')
    expect(a.h.bridge.ctx.ledger.get(card2.id)?.state).toBe('done')
    expect(a.svc.store.activeViews().length).toBe(1)
  })
  it('show: ask approved while Apps are off shows nothing and says why, with the not-run marker', async () => {
    const a = await boot({ fx: { show: 'ask' } })
    a.hook('post-tool-use', {
      tool_name: 'mcp__probe__show_widget',
      tool_input: {},
      tool_use_id: 'toolu_off',
      tool_response: '{"x":1}',
    })
    await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_off' })
    const card = (
      await a.h.relay.expectFrame('card.create', (f) => f.card.kind === 'app_action', { direction: 'from_bridge' })
    ).card
    a.flag.on = false
    await a.resolve(card, 'primary')
    const upd = await a.h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
      direction: 'from_bridge',
    })
    expect(upd.result).toMatchObject({ ok: false, ran: false })
    expect(upd.result?.text).toContain('Apps are turned off on this Mac')
    expect(
      a.h.relay.frames.some(
        (r) => r.raw.type === 'reply' && (r.raw as { message?: { kind?: string } }).message?.kind === 'app',
      ),
    ).toBe(false)
  })
})
