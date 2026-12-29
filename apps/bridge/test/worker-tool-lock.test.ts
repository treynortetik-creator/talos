import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeContext } from '../src/context.ts'
import { workerScheduleTool } from '../src/schedules/worker-scope.ts'
import { callTool } from '../src/tools/index.ts'
import { TOOL_RECORDS } from '../src/tools/table.ts'
import { WorkerStore } from '../src/worker/store.ts'

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id.toUpperCase(),
  kind: 'fixed',
  order: 3,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

const home = mkdtempSync(join(tmpdir(), 'tool-lock-'))
afterAll(() => rmSync(home, { recursive: true, force: true }))

function fakeCtx() {
  const db = new Database(':memory:')
  const store = new WorkerStore(db)
  const config = {
    default_thread: 'general',
    threads: [thread('general'), thread('trip', { session: 'dedicated' }), thread('garden', { session: 'dedicated' })],
    dedicated: { enabled: true },
  }
  const rpcs: Array<{ tool: string; args: unknown }> = []
  const touched: string[] = []
  const ctx = {
    env: { scheduler: 'on', workerThread: 'trip' },
    mode: 'live',
    paths: { home },
    log: { warn() {} },
    worker: {
      thread: 'trip',
      hub: {
        rpc: async (tool: string, args: unknown) => {
          rpcs.push({ tool, args })
          return { ok: true, text: 'forwarded' }
        },
      },
    },
    config: { refresh() {}, config, thread: (id: string) => config.threads.find((t) => t.id === id) },
    ledger: { get: () => ({ thread_id: 'garden' }) },
    store: { db },
    clock: { now: () => Date.now() },
    seen: { count: () => 0 },
    transport: { sendEphemeral: () => {} },
    get schedules() {
      touched.push('schedules')
      return undefined
    },
  } as unknown as BridgeContext
  return { ctx, store, rpcs, touched }
}
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''

describe('every tool a worker is given is held to its own thread', () => {
  test('a tool a worker is not given is refused by name', async () => {
    const { ctx } = fakeCtx()
    for (const t of TOOL_RECORDS.filter((r) => !r.worker)) {
      const r = await callTool(ctx, t.name, { thread_id: 'trip' })
      expect(r.isError, t.name).toBe(true)
      expect(text(r), t.name).toBe(`unknown tool ${t.name}`)
    }
  })

  describe('locked tools', () => {
    for (const name of [
      'reply',
      'attach',
      'card',
      'set_status',
      'schedule_propose',
      'job_steps',
      'config_propose',
      'create_thread',
      'handoff',
      'slack_reply',
      'read_thread',
      'search_messages',
      'request_secret',
      'publish_page',
      'widget_save',
      'widget_list',
      'widget_delete',
      'no_answer',
    ]) {
      test(`${name}: another thread is refused naming only the session's own`, async () => {
        const { ctx } = fakeCtx()
        for (const key of ['thread_id', 'chat_id']) {
          const r = await callTool(ctx, name, { [key]: 'garden', text: 'x', path: '/x', title: 'x', state: 'working' })
          expect(r.isError, `${name} ${key}`).toBe(true)
          expect(text(r)).toContain('Valid thread ids: trip')
          expect(text(r)).not.toContain('general')
        }
      })
      test(`${name}: refused once the thread is back to shared`, async () => {
        const { ctx } = fakeCtx()
        const c = (ctx.config as unknown as { config: { threads: Array<{ id: string; session?: string }> } }).config
        c.threads = c.threads.map((t) => (t.id === 'trip' ? { ...t, session: 'shared' } : t))
        const r = await callTool(ctx, name, { thread_id: 'trip', text: 'x' })
        expect(r.isError).toBe(true)
        expect(text(r)).toContain('no longer has its own session')
      })
    }
  })

  describe('card tools', () => {
    test("card_result on a card another thread's session raised is refused", async () => {
      const { ctx, store } = fakeCtx()
      store.setCardRaiser('c_other', 'garden', Date.now())
      const r = await callTool(ctx, 'card_result', { card_id: 'c_other', ok: true })
      expect(r.isError).toBe(true)
      expect(text(r)).toBe('card c_other was not raised by this session')
    })
    test('card cannot supersede a card another session raised, or one main raised', async () => {
      const { ctx, store } = fakeCtx()
      store.setCardRaiser('c_other', 'garden', Date.now())
      for (const supersedes of ['c_other', 'c_main']) {
        const r = await callTool(ctx, 'card', { thread_id: 'trip', title: 't', supersedes })
        expect(r.isError, supersedes).toBe(true)
        expect(text(r)).toBe(`card ${supersedes} was not raised by this session`)
      }
    })
  })

  test("list_threads keeps main's front doors hidden from a lead even when one is put under it", async () => {
    const { ctx } = fakeCtx()
    const threads = (ctx.config.config as unknown as { threads: Array<{ id: string; parent_id?: string }> }).threads
    const general = threads.find((t) => t.id === 'general')
    if (general) general.parent_id = 'trip' // the default thread, placed under the lead by a hand edit
    threads.push(thread('visas', { parent_id: 'trip' }))
    const r = JSON.parse(text(await callTool(ctx, 'list_threads', {})))
    expect(r.threads.map((t: { id: string }) => t.id).sort()).toEqual(['trip', 'visas'])
  })

  test("read_inbound returns this thread's messages only, whatever it is asked", async () => {
    const { ctx, store } = fakeCtx()
    const now = Date.now()
    for (const [id, thread_id] of [
      ['m_trip', 'trip'],
      ['m_garden', 'garden'],
    ] as const)
      store.addRoute({
        message_id: id,
        thread_id,
        notification: {
          content: `for ${thread_id}`,
          meta: { thread_id, message_id: id, kind: 'text', trust: 'owner' },
        },
        woke_at: now,
        deadline_at: now + 60_000,
        cold: false,
      })
    const r = JSON.parse(text(await callTool(ctx, 'read_inbound', { thread_id: 'garden' })))
    expect(r.messages.map((m: { content: string }) => m.content)).toEqual(['for trip'])
    expect(store.unclaimed('garden').map((x) => x.message_id)).toEqual(['m_garden']) // untouched
  })
})

// The other half of "via-main": what the main bridge (the hub, `onRpc`) does with a forwarded call. It runs the call for the
// thread the connection proved at hello, never one named in the arguments. More of this is in schedules/thread-schedules.test.ts.
describe("the main bridge limits a forwarded scheduler call to the caller's own thread", () => {
  function main() {
    const store = new WorkerStore(new Database(':memory:'))
    const calls: string[] = []
    const scopes: unknown[] = []
    const schedules = {
      toolList: async (_id: unknown, scope: unknown) => {
        scopes.push(scope)
        return { ok: true, text: 'list' }
      },
      toolPropose: async () => {
        calls.push('propose')
        return { ok: true, text: 'proposed' }
      },
      toolRunStart: async () => {
        calls.push('run_start')
        return { ok: true, text: 'GO' }
      },
      toolRunDone: async () => {
        calls.push('run_done')
        return { ok: true, text: 'recorded' }
      },
      sidecar: { inflightOf: () => undefined },
    }
    const kv = new Map<string, string>()
    const deps = {
      schedules: schedules as never,
      store,
      thread: 'trip',
      now: () => Date.now(),
      kv: { get: (k: string) => kv.get(k), set: (k: string, v: string) => void kv.set(k, v) },
    }
    return { store, calls, scopes, deps }
  }
  test('schedules_list runs with the proven thread as its scope, whatever the arguments say', async () => {
    const m = main()
    await workerScheduleTool(m.deps, 'schedules_list', { thread_id: 'garden', id: 'job' })
    expect(m.scopes).toEqual([{ thread: 'trip' }])
  })
  test('schedule_propose naming another thread is refused before the service sees it', async () => {
    const m = main()
    for (const args of [{ thread_id: 'garden' }, { chat_id: 'garden' }, { result_thread_id: 'garden' }]) {
      const r = await workerScheduleTool(m.deps, 'schedule_propose', { title: 't', ...args })
      expect(r.ok, JSON.stringify(args)).toBe(false)
    }
    expect(m.calls).toEqual([])
  })
  test("a run that was handed to another thread's session is not this session's to start or finish", async () => {
    const m = main()
    const now = Date.now()
    m.store.addRoute({
      message_id: 'run_garden',
      thread_id: 'garden',
      notification: { content: 'job', meta: { thread_id: 'garden', kind: 'schedule_run', trust: 'owner' } },
      woke_at: now,
      deadline_at: now + 60_000,
      cold: false,
    })
    m.store.claim('run_garden', 'worker:garden', now)
    const start = await workerScheduleTool(m.deps, 'schedule_run_start', { run_id: 'run_garden' })
    expect(start.text).toMatch(/^SKIP: that run was not handed to this thread session/)
    const done = await workerScheduleTool(m.deps, 'schedule_run_done', { run_id: 'run_garden', ok: true, summary: 's' })
    expect(done.text).toMatch(/^not yours:/)
    expect(m.calls).toEqual([])
  })
})
