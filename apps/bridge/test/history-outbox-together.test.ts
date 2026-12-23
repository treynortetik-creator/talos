// A message the bridge posts is written to the Mac's history and to the unsent outbox as one write. A failed outbox insert must
// not leave a message in the history that nothing will send (a retry would post it twice), and a crash between the two must not
// either. Real bridge on the FakeRelay, with faults put into its real store.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type MessageT, newId, newUlid } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { AppService } from '../src/apps/service.ts'
import type { ViewRow, ViewState } from '../src/apps/views.ts'
import { sendRow } from '../src/heartbeat/send.ts'
import { deliverAgentMessage } from '../src/tools/send.ts'
import { OutboxEnqueueError } from '../src/transport.ts'
import { mkApps, THREAD } from './apps/harness.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

type Ctx = Harness['bridge']['ctx']

const agentMessage = (): MessageT =>
  ({
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'An answer.',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  }) as MessageT

/** The outbox refuses every `reply` until the returned function is called. */
function breakOutbox(ctx: Ctx): () => void {
  const real = ctx.store.outboxAdd.bind(ctx.store)
  ctx.store.outboxAdd = (id, type, json, at) => {
    if (type === 'reply') throw new Error('database is locked')
    real(id, type, json, at)
  }
  return () => {
    ctx.store.outboxAdd = real
  }
}

const rows = (ctx: Ctx, pick: (m: MessageT) => boolean) =>
  ctx.store.page({ thread_id: THREAD, limit: 100 }).messages.filter(pick)
const activeViews = (ctx: Ctx) =>
  (ctx.store.db.query("SELECT COUNT(*) AS n FROM app_views WHERE state = 'active'").get() as { n: number }).n

async function apps() {
  const a = await mkApps()
  h = a.h
  return a
}

/**
 * What a crash at each step would leave on disk for one message: read through a second connection, which sees only what is
 * committed. Each entry is [history rows, outbox rows].
 */
function watchCommitted(ctx: Ctx, message: Pick<MessageT, 'id'>): Array<[number, number]> {
  const seen: Array<[number, number]> = []
  const disk = new Database(ctx.store.db.filename, { readonly: true })
  const look = () => {
    const n = (sql: string) => (disk.query(sql).get(message.id) as { n: number }).n
    seen.push([
      n('SELECT COUNT(*) AS n FROM messages WHERE id = ?'),
      n("SELECT COUNT(*) AS n FROM outbox WHERE json_extract(json, '$.message.id') = ?"),
    ])
  }
  const add = ctx.store.addMessage.bind(ctx.store)
  ctx.store.addMessage = (m) => {
    add(m)
    if (m.id === message.id) look()
  }
  const queue = ctx.store.outboxAdd.bind(ctx.store)
  ctx.store.outboxAdd = (id, type, json, at) => {
    queue(id, type, json, at)
    if (json.includes(message.id)) look()
  }
  const wire = (ctx.transport as unknown as { client: { send(f: Record<string, unknown>): boolean } }).client
  const send = wire.send.bind(wire)
  wire.send = (f) => {
    if ((f.message as { id?: string } | undefined)?.id === message.id) look()
    return send(f)
  }
  return seen
}

describe('an app view whose frame could not be queued', () => {
  test('leaves no message and no open view, and the retry posts exactly one', async () => {
    const a = await apps()
    const ctx = a.h.bridge.ctx
    const fix = breakOutbox(ctx)
    const first = await a.showView({ toolUseId: 'toolu_retry' })
    expect(first.result.isError).toBe(true)
    expect(first.text).toContain('Nothing was shown')
    expect(first.text).toContain('call app_show again')
    expect(rows(ctx, (m) => m.kind === 'app')).toHaveLength(0)
    expect(activeViews(ctx)).toBe(0)
    fix()
    const again = await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_retry' })
    expect(again.content[0]?.text).toStartWith('shown')
    expect(rows(ctx, (m) => m.kind === 'app')).toHaveLength(1)
    expect(activeViews(ctx)).toBe(1)
  })

  test('one the outbox kept counts as shown: a second call does not post it again', async () => {
    const a = await apps()
    const ctx = a.h.bridge.ctx
    const real = ctx.transport.sendDurable.bind(ctx.transport)
    ctx.transport.sendDurable = async (f) => {
      if (f.type !== 'reply') return real(f)
      ctx.store.outboxAdd(f.id, f.type, JSON.stringify(f), Date.now())
      throw new Error('something broke after the frame was kept')
    }
    const r = await a.showView({ toolUseId: 'toolu_kept' })
    expect(r.text).toStartWith('shown')
    ctx.transport.sendDurable = real
    const again = await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_kept' })
    expect(again.content[0]?.text).toContain('No such capture')
    expect(rows(ctx, (m) => m.kind === 'app')).toHaveLength(1)
  })
})

describe('an app view that replaces an older one', () => {
  test('leaves the older one open when it could not be queued; the retry then replaces it', async () => {
    const a = await apps()
    const ctx = a.h.bridge.ctx
    const old = await a.showView()
    const fix = breakOutbox(ctx)
    expect((await a.showView({ toolUseId: 'toolu_next' })).result.isError).toBe(true)
    expect(a.svc.store.getView(old.viewId)?.state).toBe('active')
    expect(a.updates(old.viewId)).toEqual([])
    expect(activeViews(ctx)).toBe(1)
    fix()
    const again = await a.h.bridge.callTool('app_show', { thread_id: THREAD, capture_id: 'toolu_next' })
    expect(again.content[0]?.text).toStartWith('shown')
    expect(a.svc.store.getView(old.viewId)?.state).toBe('superseded')
    await waitFor(() => a.updates(old.viewId).length === 1, 3000, 'the older view told it was replaced')
    expect(activeViews(ctx)).toBe(1)
  })
})

describe('closing a replaced app view that was cut short', () => {
  type Apps = Awaited<ReturnType<typeof apps>>

  /** What a restarted Talos runs: a new service, with nothing in memory, on the same database and files. */
  async function restarted(a: Apps, use: (svc: AppService) => Promise<void>) {
    const svc = new AppService(a.h.bridge.ctx, {
      secrets: a.sec.secrets,
      watch: false,
      tickMs: 3600_000,
      isEnabled: () => true,
    })
    try {
      await use(svc)
    } finally {
      await svc.stop()
    }
  }

  /** Keeps the answer to a view's send back once the view is queued, until `answer` is called. */
  function holdAnswer(ctx: Ctx) {
    const real = ctx.transport.sendDurable.bind(ctx.transport)
    const held = { queued: false, answer: (_refused?: Error) => {} }
    ctx.transport.sendDurable = async (f, record) => {
      if (f.type !== 'reply') return real(f, record)
      ctx.store.db.transaction(() => {
        ctx.store.outboxAdd(f.id, f.type, JSON.stringify(f), Date.now())
        record?.()
      })()
      held.queued = true
      const refused = await new Promise<Error | undefined>((r) => {
        held.answer = r
      })
      ctx.store.outboxDelete(f.id)
      if (refused) throw refused
      return { state: 'acked' }
    }
    return held
  }

  test('a stop while the new view waits for its answer: the next start closes the older one', async () => {
    const a = await apps()
    const ctx = a.h.bridge.ctx
    const old = await a.showView()
    const held = holdAnswer(ctx)
    const next = a.showView()
    await waitFor(() => held.queued, 3000, 'the new view queued')
    await restarted(a, async (svc) => {
      await svc.tick()
      expect(svc.store.getView(old.viewId)?.state).toBe('superseded')
      expect(activeViews(ctx)).toBe(1)
      await waitFor(() => a.updates(old.viewId).length > 0, 3000, 'the older view told it was replaced')
      await svc.tick()
    })
    held.answer()
    expect((await next).text).toStartWith('shown')
    expect(a.svc.store.getView((await next).viewId)?.state).toBe('active')
    expect(a.updates(old.viewId).map((u) => u.state)).toEqual(['superseded'])
  })

  test('only the newest view of each page in each thread stays open, whatever its clock said', async () => {
    const a = await apps()
    const shown = await a.showView()
    const base = a.svc.store.getView(shown.viewId) as ViewRow
    const add = (over: Partial<ViewRow>): string => {
      const view_id = a.svc.store.newViewId()
      a.svc.store.addView({ ...base, ...over, view_id })
      return view_id
    }
    const past = new Date(Date.now() - 3600_000).toISOString()
    const second = add({})
    const newest = add({ shown_at: past }) // the Mac's clock was set back
    const elsewhere = add({ thread_id: 'another-thread' })
    const others = [
      add({ server: 'another-server' }),
      add({ source: 'another-source' }),
      add({ resource_uri: 'ui://probe/another' }),
    ]
    await a.svc.tick()
    const state = (id: string) => a.svc.store.getView(id)?.state
    expect([shown.viewId, second].map(state)).toEqual(['superseded', 'superseded'])
    expect([newest, elsewhere].map(state)).toEqual(['active', 'active'])
    expect(others.map(state)).toEqual(['revoked', 'revoked', 'revoked']) // not in the catalog; none was "replaced"
  })

  test('after a restart every open request of an ended view is settled, but a card a newer view left alone stays', async () => {
    const a = await apps()
    const base = a.svc.store.getView((await a.showView()).viewId) as ViewRow
    const kinds = [
      { state: 'authorised' },
      { state: 'running' },
      { state: 'awaiting_card' },
      { state: 'authorised', card_id: 'c_1' },
      { state: 'awaiting_card', card_id: 'c_2' },
    ]
    const ids = {} as Record<ViewState, string[]>
    for (const state of ['active', 'superseded', 'closed', 'revoked'] as const) {
      const view_id = a.svc.store.newViewId()
      a.svc.store.addView({ ...base, view_id, thread_id: `thread-${state}`, state })
      ids[state] = kinds.map((k) => {
        const request_id = `ar_${newUlid()}`
        a.svc.store.addRequest({ request_id, view_id, method: 'tools/call', created_at: base.shown_at, state: k.state })
        if (k.card_id) a.svc.store.updateRequest(request_id, { card_id: k.card_id })
        return request_id
      })
    }
    await restarted(a, (svc) => svc.tick())
    const states = (v: ViewState) => ids[v].map((id) => a.svc.store.getRequest(id)?.state)
    const asTheyWere = kinds.map((k) => k.state)
    expect(states('active')).toEqual(asTheyWere)
    expect(states('superseded')).toEqual(['expired', 'expired', 'awaiting_card', 'authorised', 'awaiting_card'])
    expect(states('closed')).toEqual(kinds.map(() => 'expired'))
    expect(states('revoked')).toEqual(kinds.map(() => 'expired'))
  })
})

describe('an app message (ui/message) whose echo could not be queued', () => {
  const echoes = (ctx: Ctx) => rows(ctx, (m) => m.author === 'app' && m.kind === 'text')

  test('leaves no echo, does not reach the agent, and the app is told; the retry makes exactly one', async () => {
    const a = await apps()
    const ctx = a.h.bridge.ctx
    const v = await a.showView()
    const fix = breakOutbox(ctx)
    const f = await a.message(v.viewId, 'hello')
    const res = await a.response(f.request_id)
    expect(res.state).toBe('failed')
    expect(res.error).toEqual({
      code: 'tool_failed',
      message: 'The message could not be sent, so the agent did not get it. Try again.',
    })
    expect(echoes(ctx)).toHaveLength(0)
    expect(a.notesOf('app_message')).toHaveLength(0)
    expect(a.svc.store.getRequest(f.request_id)?.state).toBe('failed')
    fix()
    const again = await a.message(v.viewId, 'hello')
    expect((await a.response(again.request_id)).state).toBe('done')
    await waitFor(() => a.notesOf('app_message').length === 1, 3000, 'the agent told once')
    expect(echoes(ctx)).toHaveLength(1)
  })

  test('one the outbox kept still reaches the agent, once', async () => {
    const a = await apps()
    const ctx = a.h.bridge.ctx
    const v = await a.showView()
    ctx.transport.sendDurable = async (f) => {
      ctx.store.outboxAdd(f.id, f.type, JSON.stringify(f), Date.now())
      throw new Error('something broke after the frame was kept')
    }
    const f = await a.message(v.viewId, 'hello')
    expect((await a.response(f.request_id)).state).toBe('done')
    expect(echoes(ctx)).toHaveLength(1)
    expect(a.notesOf('app_message')).toHaveLength(1)
  })
})

describe('the history row and the outbox row are one write', () => {
  test('a crash at any step of a reply leaves both or neither', async () => {
    h = await startHarness()
    const ctx = h.bridge.ctx
    const m = agentMessage()
    const seen = watchCommitted(ctx, m)
    expect(await deliverAgentMessage(ctx, m, { settles: false })).toContain('sent')
    // neither while the two are written, both by the time the frame goes to the relay
    expect(seen).toEqual([
      [0, 0],
      [0, 0],
      [1, 1],
    ])
  })

  test('a reply whose history row cannot be written is not queued either', async () => {
    h = await startHarness()
    const ctx = h.bridge.ctx
    const m = agentMessage()
    const add = ctx.store.addMessage.bind(ctx.store)
    ctx.store.addMessage = (x) => {
      if (x.id === m.id) throw new Error('disk is full')
      add(x)
    }
    await expect(deliverAgentMessage(ctx, m, { settles: false })).rejects.toBeInstanceOf(OutboxEnqueueError)
    expect(ctx.store.outboxCount()).toBe(0)
  })

  test('a crash at any step of a heartbeat post leaves both or neither', async () => {
    h = await startHarness()
    const ctx = h.bridge.ctx
    const post = { message_id: newId('m'), frame_id: newUlid(), thread_id: THREAD, text: 'One item.', silent: false }
    const seen = watchCommitted(ctx, { id: post.message_id })
    await sendRow(ctx, post, Date.now())
    expect(seen).toEqual([
      [0, 0],
      [0, 0],
      [1, 1],
    ])
    expect(ctx.store.getMessage(post.message_id)?.seq).toBeNumber()
  })
})
