// The owner's `@Name` in a message lets the session that gets it read that thread, and only that thread.
import { afterEach, describe, expect, test } from 'bun:test'
import { ChannelMeta, type MessageT } from '@talos-app/protocol'
import { outsideRefusal } from '../src/agent-quiet.ts'
import type { BridgeContext } from '../src/context.ts'
import { HistoryStore } from '../src/history-store.ts'
import { storedOwnerText } from '../src/router/update-resend.ts'
import { callTool } from '../src/tools/index.ts'
import { WorkerStore } from '../src/worker/store.ts'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})
let rows = 0
const row = (m: Partial<MessageT>): MessageT => ({
  id: `m_01KBBBBBBBBBBBBBBBBBBBB${String(++rows).padStart(3, '0')}`,
  thread_id: 'garden',
  author: 'owner',
  kind: 'text',
  text: 'x',
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: '2026-12-01T00:00:00.000Z',
  ...m,
})

describe('the note on an owner message', () => {
  const start = async () => {
    h = await startHarness({
      config: ((c: { threads: unknown[] }) => ({
        ...c,
        threads: [...c.threads, thread('trip', 'Rome trip')],
      })) as never,
    })
    return h
  }
  test('names the linked thread by id, and says how to read it', async () => {
    const hh = await start()
    await hh.app.sendMessage('general', 'Use the dates from @Rome trip, please')
    await hh.waitNotes(1)
    const n = hh.notes[0] as (typeof hh.notes)[number]
    expect(ChannelMeta.safeParse(n.meta).success).toBe(true)
    expect(n.meta.linked_threads).toBe('trip')
    expect(n.content).toContain('"Rome trip"')
    expect(n.content).toContain('thread_id=trip')
    expect(n.content).toContain('read_thread')
  })
  test('a message with no link gets nothing added', async () => {
    const hh = await start()
    await hh.app.sendMessage('general', 'mail me@Rome trip')
    await hh.waitNotes(1)
    const n = hh.notes[0] as (typeof hh.notes)[number]
    expect(n.content).toBe('mail me@Rome trip')
    expect(n.meta.linked_threads).toBeUndefined()
  })

  // A tap on a choice sends the agent's own words as the owner's signed message.
  const choices = ['Yes, as in @Rome trip', 'No']
  const linksFor = async (text: string, replyTo?: Partial<MessageT> | 'unknown') => {
    const hh = await start()
    const { store } = hh.bridge.ctx
    const asked = row({ thread_id: 'general', ...(typeof replyTo === 'object' ? replyTo : {}) })
    if (typeof replyTo === 'object') store.addMessage(asked)
    await hh.app.sendMessage('general', text, replyTo ? { reply_to: asked.id } : {})
    await hh.waitNotes(1)
    const n = hh.notes[0] as (typeof hh.notes)[number]
    // sent again later, it is rebuilt from the stored message: the same reading
    const again = storedOwnerText(hh.bridge.ctx, String(n.meta.message_id))
    expect(again?.meta.linked_threads).toBe(n.meta.linked_threads as string)
    expect(again?.content.includes('thread_id=trip')).toBe(n.content.includes('thread_id=trip'))
    return n.meta.linked_threads
  }
  test('a tap on a choice the agent wrote links nothing', async () => {
    expect(await linksFor('Yes, as in @Rome trip', { author: 'agent', choices })).toBeUndefined()
  })
  test('nor does the choice with words added, in either place', async () => {
    expect(await linksFor('Hm. Yes, as in @Rome trip, thanks', { author: 'agent', choices })).toBeUndefined()
  })
  test('nor a choice of a message in another thread', async () => {
    expect(await linksFor('Yes, as in @Rome trip', { author: 'agent', choices, thread_id: 'trip' })).toBeUndefined()
  })
  test('nor an answer to a message this Mac does not hold', async () => {
    expect(await linksFor('Yes, as in @Rome trip', 'unknown')).toBeUndefined()
  })
  test("the owner's own words in an answer still link", async () => {
    expect(await linksFor('No, look in @Rome trip', { author: 'agent', choices })).toBe('trip')
  })
  test('and so do they in an answer to a message with no choices', async () => {
    expect(await linksFor('As in @Rome trip', { author: 'agent' })).toBe('trip')
  })
  test('a thread named with \u2019s after it is linked', async () => {
    expect(await linksFor('Use @Rome trip\u2019s dates')).toBe('trip')
  })
})

describe("a thread session's read of a linked thread", () => {
  function fake() {
    const history = new HistoryStore(':memory:')
    const store = new WorkerStore(history.db)
    let now = 1000
    const config = {
      default_thread: 'general',
      dedicated: { enabled: true },
      threads: [
        thread('general', 'General'),
        thread('trip', 'Trip', { session: 'dedicated' }),
        thread('garden', 'Garden', { session: 'dedicated' }),
        thread('home', 'Home'),
        thread('visas', 'Visas', { parent_id: 'trip' }),
      ],
    }
    const ctx = {
      env: { workerThread: 'trip' },
      mode: 'live',
      worker: { thread: 'trip' },
      config: { refresh() {}, config, thread: (id: string) => config.threads.find((t) => t.id === id) },
      ledger: { get: () => undefined },
      store: history,
      clock: { now: () => now },
      seen: { count: () => 0, take: () => [] },
      transport: { sendEphemeral: () => {} },
    } as unknown as BridgeContext
    const route = (id: string, meta: Record<string, string>, to = 'trip') =>
      store.addRoute({
        message_id: id,
        thread_id: to,
        notification: { content: 'x', meta: { thread_id: to, message_id: id, kind: 'text', trust: 'owner', ...meta } },
        woke_at: 1,
        deadline_at: 60_000,
        cold: false,
      })
    const read = async (thread_id: string) => {
      const r = await callTool(ctx, 'read_thread', { thread_id })
      if (r.isError) expect(r.content[0]?.text).toContain('Valid thread ids: trip, visas')
      return r.isError !== true
    }
    /** The owner writes in `trip`, linking `garden`, and the session takes the message; a little later it can read. */
    const linked = async () => {
      history.kvSet('last_owner_at:trip', String(now))
      route('m_1', { linked_threads: 'garden' })
      await callTool(ctx, 'read_inbound', {})
      now += 1000
    }
    const refused = () => outsideRefusal(history, now, 'trip') !== undefined
    return { ctx, history, store, route, read, linked, refused, later: () => (now += 1000) }
  }

  test('is allowed once the session has taken the message, for that thread only, and only to read', async () => {
    const { ctx, route, read } = fake()
    expect(await read('garden')).toBe(false)
    route('m_1', { linked_threads: 'garden' })
    expect(await read('garden')).toBe(false) // not read yet
    await callTool(ctx, 'read_inbound', {})
    expect(await read('garden')).toBe(true)
    expect(await read('home')).toBe(false)
    expect((await callTool(ctx, 'reply', { thread_id: 'garden', text: 'hi' })).isError).toBe(true)
  })
  test('is refused for words that are not the owner’s, another session’s message, and a message that was dropped', async () => {
    const { ctx, store, route, read } = fake()
    route('m_1', { linked_threads: 'garden', trust: 'agent', kind: 'handoff' })
    route('m_2', { linked_threads: 'garden', trust: 'external' })
    await callTool(ctx, 'read_inbound', {})
    route('m_3', { linked_threads: 'garden' }, 'home')
    store.claim('m_3', 'main', 1)
    route('m_4', { linked_threads: 'garden' })
    store.supersede('m_4', 'trip', 1, 'dropped')
    expect(await read('garden')).toBe(false)
  })
  test("never opens main's own threads", async () => {
    const { ctx, route, read } = fake()
    route('m_1', { linked_threads: 'general' })
    await callTool(ctx, 'read_inbound', {})
    expect(await read('general')).toBe(false)
  })
  // what a linked read returns counts as outside text for the session, as a hand-off from that thread would
  const outside: Array<[string, Partial<MessageT>]> = [
    ['a share', { via: 'share', share_content: { text: 'x' } }],
    ['a shared page with a typed note', { share_content: { text: 'x' } }],
    ['a heartbeat', { author: 'system', heartbeat: true }],
    ['an app', { author: 'app' }],
    ['an integration event', { author: 'hook', kind: 'event' }],
    ['a hand-off', { author: 'system', handoff: { label: 'Talos', type: 'TASK' } }],
    ['a card', { author: 'agent', kind: 'card' }],
    ["another session's answer", { author: 'agent' }],
  ]
  test.each(outside)('%s read through a link is outside text for the session', async (_, m) => {
    const { history, read, linked, refused, later } = fake()
    history.addMessage(row(m))
    history.addMessage(row({}))
    await linked()
    expect(refused()).toBe(false)
    expect(await read('garden')).toBe(true)
    expect(refused()).toBe(true)
    // his next words there clear it
    later()
    history.kvSet('last_owner_at:trip', String(later()))
    expect(refused()).toBe(false)
  })
  test('it counts in the sub-threads the session answers too', async () => {
    const { history, read, linked } = fake()
    history.addMessage(row({ via: 'share' }))
    await linked()
    await read('garden')
    expect(history.kvGet('outside_text_at:visas')).toBe(history.kvGet('outside_text_at:trip') as string)
    expect(history.kvGet('outside_text_at:trip')).toBeDefined()
  })
  test("the owner's own words, an empty thread, and the session's own threads do not count", async () => {
    const { history, read, linked, refused } = fake()
    await linked()
    expect(await read('garden')).toBe(true)
    history.addMessage(row({}))
    expect(await read('garden')).toBe(true)
    for (const id of ['trip', 'visas']) {
      history.addMessage(row({ thread_id: id, author: 'app' }))
      expect(await read(id)).toBe(true)
    }
    expect(refused()).toBe(false)
  })
  test('nothing is returned when that cannot be recorded', async () => {
    const { ctx, history, linked } = fake()
    history.addMessage(row({ via: 'share', text: 'from outside' }))
    await linked()
    history.kvSet = () => {
      throw new Error('disk full')
    }
    const r = await callTool(ctx, 'read_thread', { thread_id: 'garden' })
    expect(r.isError).toBe(true)
    expect(r.content[0]?.text).not.toContain('from outside')
  })
})
