// Issue #2092: the reboot-test unit must not make an ordering cycle with default.target at boot. Real generators render the
// three units; a small model of systemd's implicit target ordering finds cycles, and (where this machine's user manager
// allows) systemd itself loads copies renamed under a test-only target.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type RebootDeps, rebootUnit } from '../src/reboot-test.ts'
import { relayUnit } from '../src/relay-local-systemd.ts'
import { systemdUnit } from '../src/supervisor/cli.ts'

const TARGET = 'default.target'
const SUP = 'talos-supervisor.service'
const RELAY = 'talos-relay-local.service'
const REBOOT = 'talos-reboot-test.service'

const render = (): Record<string, string> => ({
  [SUP]: systemdUnit('/usr/bin/bun', '/opt/talos/cli.ts', '/home/alex/.talos'),
  [RELAY]: relayUnit({
    node: '/usr/bin/node',
    relayDir: '/opt/talos/apps/relay',
    webDir: '/w',
    dataDir: '/home/alex/.talos/relay-local/data',
    envFile: '/home/alex/.talos/relay-local/relay.env',
    port: 8787,
    name: 'box.example.ts.net',
  }),
  [REBOOT]: rebootUnit(
    { unit: { bun: '/usr/bin/bun', cli: '/opt/talos/cli.ts' } } as RebootDeps,
    '/home/alex/.talos',
    'Box-2',
  ),
})

const keyWords = (text: string, key: string) =>
  text
    .split('\n')
    .filter((l) => l.startsWith(`${key}=`))
    .flatMap((l) => l.slice(key.length + 1).split(/\s+/))
    .filter(Boolean)

/** Edges "a -> b" mean a starts before b. Models: explicit After=/Before=, and a target's implicit After= on each unit it wants,
 * which systemd skips when the unit already orders itself after the target. */
function orderingEdges(units: Record<string, string>): Array<[string, string]> {
  const edges: Array<[string, string]> = []
  for (const [name, text] of Object.entries(units)) {
    for (const x of keyWords(text, 'After')) edges.push([x, name])
    for (const x of keyWords(text, 'Before')) edges.push([name, x])
  }
  for (const [name, text] of Object.entries(units)) {
    for (const t of keyWords(text, 'WantedBy')) {
      const explicit = edges.some(([a, b]) => (a === t && b === name) || (a === name && b === t))
      if (!explicit) edges.push([name, t])
    }
  }
  return edges
}

function findCycle(edges: Array<[string, string]>): string[] | undefined {
  const next = new Map<string, string[]>()
  for (const [a, b] of edges) next.set(a, [...(next.get(a) ?? []), b])
  const state = new Map<string, 1 | 2>()
  const path: string[] = []
  const visit = (n: string): string[] | undefined => {
    if (state.get(n) === 2) return undefined
    if (state.get(n) === 1) return [...path.slice(path.indexOf(n)), n]
    state.set(n, 1)
    path.push(n)
    for (const m of next.get(n) ?? []) {
      const c = visit(m)
      if (c) return c
    }
    path.pop()
    state.set(n, 2)
    return undefined
  }
  for (const n of next.keys()) {
    const c = visit(n)
    if (c) return c
  }
  return undefined
}

describe('boot ordering of the three user units (#2092)', () => {
  test('the model finds the cycle in a unit that waits on the supervisor without ordering itself after the target', () => {
    const u = render()
    u[REBOOT] = u[REBOOT]!.replace('After=default.target ', 'After=')
    expect(findCycle(orderingEdges(u))).toBeDefined()
  })

  test('default.target, the supervisor, the relay and the reboot test have no ordering cycle', () => {
    const u = render()
    expect(findCycle(orderingEdges(u))).toBeUndefined()
    expect(keyWords(u[REBOOT]!, 'After')).toContain(TARGET)
  })

  test('the reboot test still waits for the supervisor, the relay and the network', () => {
    const after = keyWords(render()[REBOOT]!, 'After')
    for (const x of [SUP, RELAY, 'network-online.target']) expect(after).toContain(x)
  })

  /** Runs `systemd-analyze --user verify` on the files; null when the program is absent. */
  const verify = (files: string[]) => {
    if (!Bun.which('systemd-analyze')) return null
    try {
      const r = Bun.spawnSync(['systemd-analyze', '--user', 'verify', ...files], { stdout: 'pipe', stderr: 'pipe' })
      return { code: r.exitCode, text: `${r.stdout.toString()}${r.stderr.toString()}` }
    } catch {
      return null
    }
  }
  /** Whether verify can load units here at all: a trivial known-good unit has to pass first. */
  const canAnalyze = (() => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-2092-probe-'))
    try {
      const f = join(dir, 'talos-2092-probe.service')
      writeFileSync(f, '[Unit]\nDescription=probe\n\n[Service]\nExecStart=/bin/true\n')
      return verify([f])?.code === 0
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })()
  // skip: needs systemd-analyze and a user manager that loads units; Mac and CI hosts have neither
  test.skipIf(!canAnalyze)('systemd itself finds no ordering cycle in copies renamed under a test-only target', () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-2092-'))
    try {
      const names: Record<string, string> = {
        [SUP]: 'talos-2092-test-sup.service',
        [RELAY]: 'talos-2092-test-relay.service',
        [REBOOT]: 'talos-2092-test-reboot.service',
        [TARGET]: 'talos-2092-test.target',
      }
      const rename = (t: string) => {
        let o = t
        for (const [k, v] of Object.entries(names)) o = o.replaceAll(k, v)
        return o
          .split('\n')
          .filter((l) => !/^(EnvironmentFile|WorkingDirectory)=/.test(l))
          .map((l) => (l.startsWith('ExecStart=') ? 'ExecStart=/bin/true' : l))
          .join('\n')
      }
      for (const [k, t] of Object.entries(render())) writeFileSync(join(dir, names[k]!), rename(t))
      const wants = Object.values(names).filter((n) => n.endsWith('.service'))
      writeFileSync(join(dir, names[TARGET]!), `[Unit]\nDescription=test target for #2092\nWants=${wants.join(' ')}\n`)
      const r = verify(Object.values(names).map((n) => join(dir, n)))
      expect(r?.code).toBe(0)
      expect(r?.text).not.toMatch(/ordering cycle/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
