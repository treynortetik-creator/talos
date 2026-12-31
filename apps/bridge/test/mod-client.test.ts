import { describe, expect, test } from 'bun:test'
import { MOD_LIVE_WINDOW_MS } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { AgentTracker } from '../../../plugins/talos-app-mod/hooks/lib/agents.ts'
import { ControlRunner } from '../../../plugins/talos-app-mod/hooks/lib/controls.ts'
import type { EngineLike } from '../../../plugins/talos-app-mod/hooks/lib/engine.ts'
import { EventQueue, PromptTracker, SessionFlags, TimeSource } from '../../../plugins/talos-app-mod/hooks/lib/events.ts'
import { shouldDenyModCall, shouldDenyModTool } from '../../../plugins/talos-app-mod/hooks/lib/guard.ts'
import { BridgeLink } from '../../../plugins/talos-app-mod/hooks/lib/link.ts'
import { ModLink } from '../src/mod/link.ts'
import { talosModHello, talosModSync } from '../src/tools/mod.ts'

const SERVER = 'talos-app'
const HELLO = `mcp__${SERVER}__talos_mod_hello`
const SYNC = `mcp__${SERVER}__talos_mod_sync`

function bridgeEnd(clock: FakeClock) {
  const sinks: unknown[] = []
  const record = (value: unknown) => void sinks.push(value)
  const rec = (m: string, f?: object) => record({ m, ...f })
  const log = { debug: rec, info: rec, warn: rec, error: rec, security: rec }
  const secret = { value: '' }
  const make = () =>
    new ModLink({
      clock,
      log,
      keys: {
        write: (k) => {
          secret.value = k
        },
      },
      sink: { state: record, inventory: record, event: record, result: record },
    })
  return { sinks, make, secret }
}

type Rig = ReturnType<typeof rig>
function rig() {
  const clock = fakeClock()
  const bridge = bridgeEnd(clock)
  let link = bridge.make()
  const calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = []
  const engine: EngineLike = {
    plugin: { name: 'talos-app-mod' },
    // the bridge's key file, as the mod reads it with $.fs
    secret: { read: async () => bridge.secret.value },
    turn: { abort: async () => undefined },
    clock: { now: async () => clock.now(), every: () => 1, after: () => 1 },
    mcp: {
      async call(server, tool, args = {}) {
        calls.push({ server, tool, args })
        const handler = tool === 'talos_mod_hello' ? talosModHello : talosModSync
        // the real tool handlers; only the context is thin
        return handler.handler({ mod: link } as never, args)
      },
    },
    tool: { list: async () => [HELLO, SYNC].map((name) => ({ name, mcp: name.startsWith('mcp__') })) },
    command: {
      list: async () => [{ name: 'model', description: 'Switch model', source: 'builtin' }],
      run: async () => ({}),
    },
    config: {
      list: async () => [
        { key: 'model', value: 'opus', options: ['default', 'opus', 'sonnet'], provider: { plugin: 'engine' } },
        { key: 'effort', value: 'high', options: ['low', 'high'], provider: { plugin: 'engine' } },
        { key: 'quality.strict', value: true, provider: { plugin: 'quality' } },
      ],
    },
    session: {
      id: async () => 'sess_1',
      model: async () => 'claude-opus-5-5',
      version: async () => ({ version: '2.1.312' }),
      usage: async () => ({
        context: { tokens: 50000, window: 200000, percent: 25 },
        rateLimits: [],
        cost: { usd: 1.25 },
      }),
      surfaces: async () => ['terminal'],
      compact: async () => ({}),
    },
  }
  const time = new TimeSource()
  const events = new EventQueue(time.now)
  const flags = new SessionFlags(events)
  const prompts = new PromptTracker(events)
  const client = () =>
    new BridgeLink(engine, flags, events, { capabilities: ['inventory', 'permission_close'], version: '2.1.312' }, time)
  return {
    engine,
    events,
    clock,
    bridge,
    calls,
    flags,
    prompts,
    client,
    get link() {
      return link
    },
    restartBridge() {
      link = bridge.make()
    },
  }
}

const tick = async (r: Rig, link: BridgeLink, advance = 2000) => {
  r.clock.advance(advance)
  await link.tick()
}

describe('connecting', () => {
  test('a bridge restart (new ModLink, no key) is unauthorized once, then the mod says hello and resends everything', async () => {
    const r = rig()
    const c = r.client()
    await tick(r, c)
    r.restartBridge()
    r.clock.advance(MOD_LIVE_WINDOW_MS + 1)
    await tick(r, c) // unauthorized -> key forgotten, no backoff
    await tick(r, c) // hello + full sync
    expect(r.link.liveState()?.session_id).toBe('sess_1')
    expect(r.link.liveInventory()?.commands.length).toBeGreaterThan(0)
  })
})

describe('the key', () => {
  test('never appears in a state, an event, an inventory, a result or a bridge log line', async () => {
    const r = rig()
    const c = r.client()
    await tick(r, c)
    r.flags.turnStart('t1')
    r.prompts.opened('x', 'Bash', `sha256:${'c'.repeat(64)}`)
    await tick(r, c)
    const key = r.bridge.secret.value
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // not even in the arguments another plugin's mcp.call hook would see
    expect(JSON.stringify(r.calls)).not.toContain(key)
    expect(JSON.stringify([r.bridge.sinks, r.link.snapshot()])).not.toContain(key)
  })
})

describe('the guard', () => {
  const self = 'talos-app-mod'
  test('tool.check and tool.call deny every caller of a bridge mod tool, with no exception (F5)', () => {
    for (const t of ['mcp__talos-app__talos_mod_sync', 'mcp__talos-app__talos_mod_hello', 'mcp__x__talos_mod_future'])
      expect(shouldDenyModTool(t)).toBe(true)
    expect(shouldDenyModTool(7)).toBe(true) // unreadable: denied
    expect(shouldDenyModTool(undefined)).toBe(true)
  })
  test('mcp.call: only this plugin may call a bridge mod tool; another plugin, the engine or an unknown origin is denied (F1)', () => {
    for (const tool of ['talos_mod_hello', 'talos_mod_sync']) {
      expect(shouldDenyModCall(tool, self, self)).toBe(false)
      expect(shouldDenyModCall(tool, 'other-plugin', self)).toBe(true)
      expect(shouldDenyModCall(tool, 'engine', self)).toBe(true)
      expect(shouldDenyModCall(tool, undefined, self)).toBe(true)
    }
    expect(shouldDenyModCall(undefined, self, self)).toBe(true)
    // other tools on any server are none of its business
    expect(shouldDenyModCall('reply', 'other-plugin', self)).toBe(false)
  })
})

test('Stop ends only live commands from this turn, leaving helpers and other turns alone', async () => {
  const { engine, flags, events } = rig()
  const tracker = new AgentTracker()
  const stopped: string[] = []
  engine.tasks = { stop: async (id) => ({ result: stopped.push(id), isError: id === 'just-ended' }) }
  tracker.shellStarted('old', 'shell', '', 1, undefined, 'earlier')
  tracker.shellStarted('child', 'shell', '', 2, 'helper', 'now')
  tracker.shellStarted('done', 'monitor', '', 3, undefined, 'now')
  tracker.taskEnded('done', 'completed', 4)
  tracker.shellStarted('sleep', 'shell', '', 5, undefined, 'now')
  tracker.shellStarted('just-ended', 'shell', '', 6, undefined, 'now')
  const answer = Promise.withResolvers<unknown>()
  const run = new ControlRunner(engine, flags, events, new Set(['stop', 'agent_stop']), answer.resolve, tracker)
  await run.handle([{ control_id: 'one', action: 'stop', turn_id: 'now' }])
  expect(await answer.promise).toMatchObject({ ok: true, text: 'Stopped.' })
  expect(stopped).toEqual(['sleep', 'just-ended'])
})
