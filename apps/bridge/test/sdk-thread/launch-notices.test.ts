// What an SDK thread is told about its own launch: the servers left out, the extra lock's line and the folder settings not loaded, each once
// per start, in the words and with the repeat window of a pane thread. The expected lines are the pane manager's own, from the same plan.
import { expect, it } from 'bun:test'
import { WORKER_TIMING, type WorkerPlan, type WorkerPlanRequest } from '@talos-app/protocol'
import { fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { tempHome } from '../helpers.ts'
import { setup, TRIP } from '../worker-lifecycle/harness.ts'
import { hostPart } from './host-part.ts'

type Told = Pick<Extract<WorkerPlan, { launch: unknown }>, 'mcpLeftOut' | 'lockNote' | 'settingsIgnored'>

const flush = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}

const planOf = (r: WorkerPlanRequest, told: Told): WorkerPlan => ({
  launch: {
    session: 't-trip',
    argv: [
      '/usr/bin/claude',
      '--settings',
      '/h/workers/trip/settings.json',
      r.resume ? '--resume' : '--session-id',
      r.sessionId,
      '--mcp-config=/h/workers/trip/mcp.json',
    ],
    cwd: r.thread.cwd,
    env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: 'trip', TALOS_APP_WORKER_NONCE: r.nonce },
  },
  settingsJSON: '{}',
  cwd: r.thread.cwd,
  ...told,
})

function rig(
  told: (planned: number) => Told,
  o: {
    post?: () => 'sent' | 'failed'
    hung?: string[]
    home?: string
  } = {},
) {
  const home = o.home ?? tempHome()
  const clock = fakeClock()
  const posts: string[] = []
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const saved = new Map<string, StoredSdk>()
  const mcpFile = JSON.stringify({ mcpServers: { 'talos-app': { command: 'node' }, bad: { command: 'node' } } })
  const hung = o.hung ?? []
  const sdk = fakeSdkQuery({ hungMcp: hung, readMcpFile: () => mcpFile })
  let planned = 0
  let launchThrows = false
  let refused = false
  let spoiled = false
  const runner = new SdkThreadRunner({
    ...hostPart(home),
    clock,
    queryFn: ((p) => {
      if (launchThrows) throw new Error('no such program')
      return (sdk.queryFn as unknown as SdkQueryFn)(p)
    }) as SdkQueryFn,
    threads: () => [TRIP],
    runtime: () => 'sdk',
    plan: (r) => {
      const plan = planOf(r, told(++planned)) as Extract<WorkerPlan, { launch: unknown }>
      const argv = spoiled ? [...plan.launch.argv, '--bare'] : plan.launch.argv
      return {
        ...plan,
        launch: { ...plan.launch, argv, beforeStart: () => (refused ? 'the lock changed' : null) },
      }
    },
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sessionSaved: () => true,
    newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
    nonce: () => 'ab'.repeat(16),
    store: {
      load: () => Object.fromEntries(saved),
      save: (id, s) => {
        saved.set(id, structuredClone(s))
        return true
      },
      delete: (id) => saved.delete(id),
    },
    audit: (e, f) => void audits.push([e, f]),
    post: async (_t, text) => {
      posts.push(text)
      return o.post?.() ?? 'sent'
    },
    pinnedClaudeVersion: () => null,
    options: { realFile: (p) => p, readFile: () => mcpFile },
  })
  return {
    home,
    clock,
    posts,
    audits,
    sdk,
    runner,
    hung,
    failLaunch: (on: boolean) => {
      launchThrows = on
    },
    refuse: (on: boolean) => {
      refused = on
    },
    spoil: (on: boolean) => {
      spoiled = on
    },
    async start() {
      const got = await runner.notify('trip', 'resume') // no message owed: only what the launch says is posted
      await flush()
      return got
    },
    async park() {
      await runner.park('trip', 'owner')
      expect(runner.stateOf('trip')).toBe('parked')
    },
  }
}

/** What a pane thread is told for the same plan (the real manager, on a fake host). */
async function paneSays(told: Told): Promise<string[]> {
  const x = setup({ plan: (r) => planOf(r, told) })
  await x.tick()
  await x.m.start('trip')
  await x.tick()
  return x.posts.map(([, text]) => text)
}

const NOTICES: Array<[string, Told, string]> = [
  ['a server that was not found', { mcpLeftOut: { missing: ['notion'], refused: [] } }, 'were not found'],
  ['a server that is not allowed', { mcpLeftOut: { missing: [], refused: ['computer-use'] } }, "can't be on a thread"],
  [
    'the extra lock',
    { lockNote: "Talos couldn't read its settings, so the extra lock stays on" },
    'extra lock stays on',
  ],
  ['the folder settings not loaded', { settingsIgnored: '.claude/settings.json has hooks' }, 'has hooks'],
]

for (const [name, told, words] of NOTICES) {
  it(`an SDK thread is told once per start about ${name}, as a pane thread is`, async () => {
    const pane = await paneSays(told)
    expect(pane).toHaveLength(1)
    expect(pane[0]).toContain(words)
    const r = rig(() => told)
    expect(await r.start()).toBe('started')
    expect(r.posts).toEqual(pane)
    // a second start inside the repeat window says nothing again; one after it does
    await r.park()
    expect(await r.start()).toBe('started')
    expect(r.posts).toEqual(pane)
    await r.park()
    r.clock.advance(WORKER_TIMING.notice_debounce_s * 1000)
    expect(await r.start()).toBe('started')
    expect(r.posts).toEqual([...pane, ...pane])
    r.runner.detach()
  })
}
