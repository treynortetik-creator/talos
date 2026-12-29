// #2436: the owner's Stop (and the stop inside a Restart) does not wait for a bridge that hangs before it answers its handshake. A real
// MainRuntime and MainBridge with real processes: one that never answers, and one that answers like a bridge does.
import { afterEach, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { sleep, t, waitFor } from '@talos-app/testkit'
import { releaseLock, takeLock } from '../../src/supervisor/lock.ts'
import { MainBridge } from '../../src/supervisor/main-bridge.ts'
import { MainRuntime } from '../../src/supervisor/main-runtime.ts'
import { world } from './config-dir-world.ts'

/** Answers `initialize` and nothing else, and ends when its input does. */
const ANSWERS = `
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  for (let i = buf.indexOf('\\n'); i >= 0; i = buf.indexOf('\\n')) {
    const m = JSON.parse(buf.slice(0, i))
    buf = buf.slice(i + 1)
    if (m.method === 'initialize')
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } }) + '\\n')
  }
})
process.stdin.on('end', () => process.exit(0))
`
/** Never answers, and takes a moment to end once its input does. */
const HANGS = `process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(0), 200))`
type Kind = 'answers' | 'hangs' | 'fails'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function rig(kinds: Kind[], after: Kind = 'answers') {
  const w = world()
  const script = join(w.home, 'answers.cjs')
  writeFileSync(script, ANSWERS)
  const main = new MainRuntime(w.home, w.deps, w.sdk.queryFn)
  const made: Array<{ kind: Kind; pid: number | null; othersAlive: number }> = []
  class Watched extends StdioClientTransport {
    entry: (typeof made)[number] | undefined
    override start() {
      const started = super.start()
      if (this.entry) this.entry.pid = this.pid
      return started
    }
  }
  // Process identity has its own tests. This fixture owns every child it launches.
  const startOf = (pid: number) => String(pid)
  const bridge = new MainBridge(
    () => 'build',
    startOf,
    () => {},
    {
      lockStartOf: startOf,
      baseMs: 20,
      makeTransport: (p) => {
        const kind = kinds[made.length] ?? after
        const run = {
          answers: { command: process.execPath, args: [script] },
          hangs: { command: process.execPath, args: ['-e', HANGS] },
          fails: { command: 'false', args: [] },
        }[kind]
        const tr = new Watched({ ...p, ...run })
        tr.entry = { kind, pid: null, othersAlive: made.filter((m) => m.pid !== null && alive(m.pid)).length }
        made.push(tr.entry)
        return tr
      },
    },
  )
  const sdk = (main as unknown as { sdk: { bridge: MainBridge } }).sdk
  sdk.bridge = bridge
  expect(takeLock(w.home, startOf)).toBe(true)
  cleanups.push(async () => {
    await bridge.close()
    releaseLock(w.home, startOf)
    for (const m of made) if (m.pid !== null && alive(m.pid)) process.kill(m.pid, 'SIGKILL') // processes this test started
  })
  const up = (n: number) => made[n]?.pid != null && bridge.owns(made[n].pid)
  return { w, main, bridge, made, up }
}

/** Far under the 60 s handshake limit. */
const atOnce = (p: Promise<unknown>) => Promise.race([p.then(() => 'done'), sleep(t(1500)).then(() => 'still waiting')]) // timing-ok: the wait itself is under test

it(
  'Stop works at once while Main’s own bridge hangs in its start, and the bridge is started again without Main',
  async () => {
    const r = rig(['hangs'])
    const start = r.main.attachOrStart(true)
    await waitFor(() => r.made[0]?.pid != null, 5000, 'the hanging bridge')
    expect(await atOnce(r.main.stop())).toBe('done')
    await start
    expect(r.main.status()).toMatchObject({ phase: 'stopped', stopReason: 'user' })
    expect(r.w.events.map((e) => e.kind)).toEqual(['stopped']) // the owner's stop, not a start that failed
    expect(r.w.sdk.children).toHaveLength(0)
    // the phone reaches this Mac through the bridge, so a stopped Main keeps one
    await waitFor(() => r.up(1), 15_000, 'the bridge is back')
    expect(r.made[1]?.othersAlive).toBe(0) // never two at once
    expect(r.w.sdk.children).toHaveLength(0)
    await r.main.start()
    expect(r.main.status().phase).toBe('running')
    expect(r.made).toHaveLength(2) // that bridge is used
    await r.main.stop()
  },
  t(80_000), // over the sum of the waits at waitFor’s own x3
)

it(
  'a Restart that lands on a hanging start: the new bridge waits for the old process to end, and a failed one is still retried',
  async () => {
    const r = rig(['answers', 'hangs', 'fails'])
    await r.main.attachOrStart(true)
    await r.main.stop()
    process.kill(r.made[0]!.pid!, 'SIGKILL') // the fake bridge this test started
    await waitFor(() => r.made[1]?.pid != null, 5000, 'the hanging relaunch')
    const start = r.main.start()
    await waitFor(() => r.main.status().phase === 'starting', 5000, 'the start')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(await atOnce(r.main.stop({ quiet: true }))).toBe('done')
    await start
    // what restart-wiring.ts does after the stop
    await r.main.closeBridge()
    expect(alive(r.made[1]!.pid!)).toBe(false)
    await r.main.start()
    await r.main.reviveBridge()
    expect(r.main.status()).toMatchObject({ phase: 'stopped', stopReason: 'start_failed' })
    expect(r.made[2]).toMatchObject({ kind: 'fails', othersAlive: 0 })
    await waitFor(() => r.up(3), 15_000, 'the bridge is back')
  },
  t(80_000),
)
