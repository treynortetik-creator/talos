// The world the switch tests share: the real pane lifecycle on its fake panes and the real SDK runner on a fake query, on one home
// (switch-both-ways.test.ts, switch-races.test.ts). The runner and the lifecycle each ask the other the way the supervisor wires them.
import type { WorkerThread } from '@talos-app/protocol'
import { fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { dedicatedThreads } from '../../src/supervisor/workers-wiring.ts'
import { giveSession, peekHandoff, takeHandoff } from '../../src/worker-lifecycle/index.ts'
import { setup, TRIP } from '../worker-lifecycle/harness.ts'
import { hostPart } from './host-part.ts'

/** Lets the promises in flight (and one timer turn) settle. */
export const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

export function world(useDefault = false, liveSessionId?: () => Promise<string | null>) {
  let runtime: 'cli' | 'sdk' = 'cli'
  let runner: SdkThreadRunner | undefined
  const thread = (): WorkerThread => {
    const config = {
      default_thread: 'general',
      dedicated: { enabled: true },
      sdk_default: runtime === 'sdk',
      threads: [{ id: 'trip', kind: 'fixed', session: 'dedicated', ...(useDefault ? {} : { runtime }) }],
    }
    const listed = dedicatedThreads(config, TRIP.cwd)?.[0]
    if (!listed) throw new Error('missing dedicated thread')
    return { ...TRIP, ...listed }
  }
  const x = setup({
    saved: () => true,
    ...(liveSessionId && { liveSessionId }),
    sdk: { owns: (id) => runner?.owns(id) ?? false, live: () => runner?.liveCount() ?? 0 },
  })
  x.setThreads(() => [thread()])
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  const plans: Array<{ sessionId: string; resume: boolean }> = []
  runner = new SdkThreadRunner({
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    threads: () => (thread().runtime === 'sdk' ? [thread()] : []),
    runtime: () => thread().runtime ?? 'cli',
    plan: (r) => {
      plans.push({ sessionId: r.sessionId, resume: r.resume })
      return {
        launch: {
          session: `t-${r.thread.id}`,
          argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
          cwd: r.thread.cwd,
          env: { ...r.baseEnv },
        },
        settingsJSON: '{}',
        cwd: r.thread.cwd,
      }
    },
    ...hostPart(),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
    sessionSaved: () => true,
    newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
    nonce: () => 'ab'.repeat(16),
    paneHolds: (id) => x.lifecycle.holds(id),
    handoff: {
      peek: (id) => peekHandoff(x.home, id),
      take: (id) => takeHandoff(x.home, id),
      give: (id, sid, owed, folder) => giveSession(x.home, id, sid, owed, folder),
    },
    store: fileSdkStore(x.home),
    audit: () => {},
    options: { realFile: (p) => p },
  })
  /** How many sessions run for the thread right now: the pane, and each SDK child not closed. */
  const running = () => (x.hosts.get('trip')?.running ? 1 : 0) + sdk.children.filter((c) => !c.closed).length
  const flip = (to: 'cli' | 'sdk') => {
    runtime = to
    x.setThreads(() => [thread()])
  }
  return { x, runner, clock, sdk, plans, running, flip, thread }
}
