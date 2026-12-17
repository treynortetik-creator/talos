// A small rig: the real SdkThreadRunner on the testkit's fake query and fake clock (as in test/sdk-thread/steer.test.ts).
import { WORKER_POINTER_TEXT, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { hostPart } from '../sdk-thread/host-part.ts'

export const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}
export const SID = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`
export const THREAD: WorkerThread = { ...FAKE_THREAD, id: 'trip', name: 'Trip', cwd: '/home/alex/work' }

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

export type Sent = { message: { content: string }; priority?: string; uuid?: string }

export function rig(o: Parameters<typeof fakeSdkQuery>[0] = {}, thread: () => WorkerThread = () => THREAD) {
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
        env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    ...hostPart(),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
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
  }
  const runner = new SdkThreadRunner(port)
  const sent = (n = sdk.children.length - 1) => (sdk.children[n]?.inputs ?? []) as Sent[]
  const pointers = () =>
    sdk.children.flatMap((c) => c.inputs as Sent[]).filter((m) => m.message.content === WORKER_POINTER_TEXT)
  return { clock, sdk, store, runner, posts, audits, sent, pointers }
}
