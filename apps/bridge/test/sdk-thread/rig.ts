// The real SdkThreadRunner on the testkit's fake query and fake clock, for the tests that drive a thread's session.
import { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { testTempDir } from '../temp-dirs.ts'
import { hostPart } from './host-part.ts'

export const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}
export const SID = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`
export const THREAD: WorkerThread = { ...FAKE_THREAD, id: 'trip', name: 'Trip', cwd: '/nohome/alex/work' }

export class MemStore implements SdkStore {
  readonly map = new Map<string, StoredSdk>()
  load() {
    return Object.fromEntries([...this.map].map(([k, v]) => [k, structuredClone(v)]))
  }
  save(id: string, s: StoredSdk) {
    this.map.set(id, structuredClone(s))
    return true
  }
  delete(id: string) {
    return this.map.delete(id) || true
  }
}

/** The real records of what waits for thread `trip` in this home: `route` puts the owner's item of one kind there, woken at `at`. */
export function records(home: string) {
  const db = new Database(join(home, 'history.sqlite'))
  const store = new WorkerStore(db)
  const route = (id: string, kind: string, at: number) => {
    const notification = { content: id, meta: { message_id: id, kind, trust: 'owner' } } as never
    store.addRoute({ message_id: id, thread_id: 'trip', notification, woke_at: at, deadline_at: at, cold: true })
  }
  return { db, store, route, waiting: () => store.waiting('trip').map((r) => r.message_id) }
}

export type Sent = { message: { content: string }; priority?: string; uuid?: string }

/** What a thread's launch plan can carry beyond the plain one. */
export type Start = { env?: Record<string, string> }

export function rigPort(
  o: Parameters<typeof fakeSdkQuery>[0] = {},
  thread: () => WorkerThread = () => THREAD,
  start: Start = {},
  more: Partial<SdkThreadPort> = {},
) {
  const clock = fakeClock()
  const sdk = fakeSdkQuery({ commands: [{ name: 'compact' }], ...o })
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const store = new MemStore()
  const posts: Array<[string, string]> = []
  let ids = 0
  const port: SdkThreadPort = {
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    threads: () => [thread()],
    runtime: () => 'sdk',
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce, ...start.env },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    ...hostPart(),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
    sessionSaved: () => true,
    newSessionId: () => SID(++ids),
    nonce: () => 'ab'.repeat(16),
    release: () => undefined,
    handoff: { peek: () => null, take: () => null, give: () => undefined },
    store,
    audit: (e, f) => void audits.push([e, f]),
    toolAsks: { ask: () => undefined, withdrawn: () => undefined },
    post: async (t, text) => {
      posts.push([t, text])
      return 'sent'
    },
    pinnedClaudeVersion: () => null,
    options: { realFile: (p) => p },
    trace: { append: () => undefined, error: () => undefined },
    ...more,
  }
  return { port, sdk, clock, store, posts, audits }
}

/** The runner as the supervisor wires it (wiring.ts), on the same fakes and a Talos home of its own. */
export function wired(
  sdk: { queryFn: unknown },
  thread: () => WorkerThread = () => ({ ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }),
  more: Partial<SdkThreadPort> = {},
) {
  const { port, clock, posts } = rigPort({}, thread, {}, more)
  const home = realpathSync(testTempDir('talos-wired-'))
  const queryFn = sdk.queryFn as SdkQueryFn
  const w = createSdkRunner({ ...port, home, queryFn, maxLive: () => null, liveElsewhere: () => 0 })
  return { home, clock, posts, w }
}

export function rig(...args: Parameters<typeof rigPort>) {
  const { port, sdk, clock, store, posts, audits } = rigPort(...args)
  const runner = new SdkThreadRunner(port)
  const sent = (n = sdk.children.length - 1) => (sdk.children[n]?.inputs ?? []) as Sent[]
  const pointers = () =>
    sdk.children.flatMap((c) => c.inputs as Sent[]).filter((m) => m.message.content === WORKER_POINTER_TEXT)
  // a long chat on its way to sleep (sleep-compact.ts): the next session, one big reply, time passing
  const wake = async () => {
    await runner.notify('trip')
    await flush()
    clock.advance(0) // the new session's start
    await flush()
  }
  const reply = async () => {
    const usage = { input_tokens: 200_000, cache_creation: { ephemeral_1h_input_tokens: 500 } }
    sdk.last().say({ type: 'assistant', message: { content: [], usage } } as never)
    await finish()
  }
  const finish = async () => {
    sdk.last().finishTurn()
    await flush()
  }
  const crash = async () => {
    sdk.last().exit(1)
    await flush()
  }
  const sleep = async (ms = 30 * 60_000) => {
    clock.advance(ms)
    await flush()
  }
  const state = () => runner.stateOf('trip')
  const toSleep = async () => {
    await wake()
    await reply()
    await sleep()
  }
  return {
    clock,
    sdk,
    store,
    runner,
    posts,
    audits,
    sent,
    pointers,
    wake,
    reply,
    sleep,
    toSleep,
    state,
    finish,
    crash,
  }
}

/** A saved transcript that was compacted: the message 'before' lies before the cut, 'after' behind it. */
export function compactedChat(sessionId: string): string {
  const inbox = (id: string) => {
    const content = JSON.stringify({ messages: [{ meta: { thread_id: 'trip', message_id: id } }] })
    const call = { type: 'tool_use', id, name: 'mcp__talos-app__read_inbound' }
    const got = { type: 'tool_result', tool_use_id: id, content }
    return [
      { type: 'assistant', content: [call] },
      { type: 'user', content: [got] },
    ]
  }
  const cut = { type: 'system', subtype: 'compact_boundary', content: '', parentUuid: null }
  const summary = { type: 'user', content: 'Summary', isCompactSummary: true }
  const uuid = (n: number) => `bbbbbbbb-0000-4000-8000-00000000000${n}`
  const rows = [...inbox('before'), cut, summary, ...inbox('after')].map(({ content, ...row }, i) => {
    const at = { uuid: uuid(i), parentUuid: i ? uuid(i - 1) : null, sessionId, message: { content } }
    return JSON.stringify({ ...at, ...row })
  })
  return `${rows.join('\n')}\n`
}
