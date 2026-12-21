// `talos-app reboot-test before|after|unit` (src/reboot-test.ts): the restart check for a machine that runs Talos unattended.
// The machine's own facts (boot id, lingering, systemd units, the peer ledger) are fakes; the marker, the Main state file and
// the report are real files in a scratch Talos home.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CliIO } from '../src/cli-main.ts'
import type { BridgeEnv } from '../src/config.ts'
import type { KeepAlive } from '../src/doctor-wsl.ts'
import { PeerLedger } from '../src/peer/ledger.ts'
import { cmdRebootTest, MARKER_FILE, type RebootDeps, type RebootProbes, rebootUnit } from '../src/reboot-test.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const T0 = Date.parse('2026-12-05T03:00:00Z')

function world(over: { probes?: Partial<RebootProbes>; machine?: string | undefined } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'talos-reboot-test-'))
  dirs.push(root)
  const home = join(root, 'home')
  const reports = join(root, 'reports')
  mkdirSync(join(home, 'run'), { recursive: true })
  let clock = T0
  const out: string[] = []
  const err: string[] = []
  const io = {
    out: (l: string) => void out.push(l),
    err: (l: string) => void err.push(l),
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
  } as unknown as CliIO
  const state = {
    boot: 'boot-1' as string | null,
    linger: 'yes' as 'yes' | 'no' | null,
    active: { 'talos-supervisor.service': true, 'talos-relay-local.service': true } as Record<string, boolean | null>,
    tasks: [] as Array<{ id: string; at: number; answered: boolean }>,
    bootTime: (T0 + 10_000) as number | null, // the kernel started 10 s after the arming
    keepAlive: { held: true, pid: 4242, trigger: 'startup' } as KeepAlive,
  }
  const probes: RebootProbes = {
    bootId: () => state.boot,
    linger: () => state.linger,
    unitActive: async (u) => state.active[u] ?? null,
    bootTimeMs: () => state.bootTime,
    keepAlive: () => state.keepAlive,
    tasks: (since) => state.tasks.filter((t) => t.at >= since),
    ...over.probes,
  }
  const deps: RebootDeps = {
    probes,
    machine: 'machine' in over ? over.machine : 'Box-2',
    reportDir: reports,
    unit: { bun: '/usr/bin/bun', cli: '/opt/talos/apps/bridge/src/cli.ts' },
    installedUnitPath: join(root, 'systemd-user', 'talos-reboot-test.service'),
  }
  const env = { home } as BridgeEnv
  /** Main's state file, written at `at` (default: 20 s after the boot). */
  const mainState = (line: string, at = T0 + 30_000) => {
    const f = join(home, 'run', 'main-state')
    writeFileSync(f, `${line}\n`)
    utimesSync(f, at / 1000, at / 1000)
  }
  const run = (...args: string[]) => cmdRebootTest(env, args, io, deps)
  const report = () => {
    const f = readdirSync(reports)
    expect(f).toHaveLength(1)
    return JSON.parse(readFileSync(join(reports, f[0] as string), 'utf8')) as {
      ok: boolean
      machine: string
      checks: Array<{ name: string; ok: boolean; detail: string }>
      boot_before: string | null
      boot_after: string | null
      keepalive_trigger: string
    }
  }
  return { home, reports, out, err, deps, state, mainState, run, report, io, clock: () => clock }
}

/** The machine as it is after a good restart, with one TASK that came in during it and was answered. */
async function restarted(w: ReturnType<typeof world>) {
  w.mainState('main=running')
  expect(await w.run('before')).toBe(0)
  w.state.boot = 'boot-2'
  w.state.tasks = [{ id: 'm-1', at: T0 + 60_000, answered: true }]
}

describe('reboot-test: the name of the machine', () => {
  test('both phases refuse with no TALOS_MACHINE, naming it; nothing is written', async () => {
    const w = world({ machine: undefined })
    expect(await w.run('before')).toBe(2)
    expect(w.err.join('\n')).toContain('TALOS_MACHINE')
    expect(existsSync(join(w.home, MARKER_FILE))).toBe(false)
    expect(await w.run('after')).toBe(2)
  })

  test('the report file is named for the date and the machine, as a slug', async () => {
    const w = world({ machine: 'Box 2!' })
    await restarted(w)
    await w.run('after', '--wait', '0')
    expect(readdirSync(w.reports)).toEqual(['2026-12-05-box-2.json'])
  })
})

describe('reboot-test before', () => {
  test('arms a marker (private) with the boot id and the time, and prints the steps', async () => {
    const w = world()
    w.mainState('main=running')
    expect(await w.run('before')).toBe(0)
    const m = JSON.parse(readFileSync(join(w.home, MARKER_FILE), 'utf8'))
    expect(m).toMatchObject({ boot_id: 'boot-1', armed_at: T0 })
    expect(w.out.join('\n')).toContain('reboot-test after')
  })

  test('says what is already wrong before the restart (lingering off, a unit down), still arms', async () => {
    const w = world()
    w.state.linger = 'no'
    w.state.active['talos-relay-local.service'] = false
    expect(await w.run('before')).toBe(0)
    const said = w.out.concat(w.err).join('\n')
    expect(said).toContain('lingering is off')
    expect(said).toContain('talos-relay-local.service is not active')
  })
})

describe('reboot-test after', () => {
  test('a good restart: every check passes, the report is written, the marker is used up', async () => {
    const w = world()
    await restarted(w)
    expect(await w.run('after', '--wait', '0')).toBe(0)
    const r = w.report()
    expect(r.ok).toBe(true)
    expect(r.machine).toBe('Box-2')
    expect(r.checks.map((c) => c.name)).toEqual(['rebooted', 'linger', 'supervisor', 'relay-local', 'main', 'task'])
    expect(r.checks.every((c) => c.ok)).toBe(true)
    expect(existsSync(join(w.home, MARKER_FILE))).toBe(false)
    expect(JSON.stringify(r)).not.toContain(w.home)
  })

  test('the machine did not restart (same boot id): fails, however well everything else looks', async () => {
    const w = world()
    await restarted(w)
    w.state.boot = 'boot-1'
    expect(await w.run('after', '--wait', '0')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'rebooted')?.ok).toBe(false)
  })

  test('lingering off, or a unit not active, each fail on their own', async () => {
    const a = world()
    await restarted(a)
    a.state.linger = 'no'
    expect(await a.run('after', '--wait', '0')).toBe(1)
    expect(
      a
        .report()
        .checks.filter((c) => !c.ok)
        .map((c) => c.name),
    ).toEqual(['linger'])
    const b = world()
    await restarted(b)
    b.state.active['talos-supervisor.service'] = false
    b.state.active['talos-relay-local.service'] = null
    expect(await b.run('after', '--wait', '0')).toBe(1)
    expect(
      b
        .report()
        .checks.filter((c) => !c.ok)
        .map((c) => c.name),
    ).toEqual(['supervisor', 'relay-local'])
  })

  test('stops at a final failure even while another check is pending', async () => {
    const w = world()
    await restarted(w)
    w.state.linger = 'no'
    w.state.tasks = []
    const start = w.clock()
    expect(await w.run('after')).toBe(1)
    expect(w.clock()).toBe(start)
  })

  test('Main at the sign-in screen fails at once, and waits for nobody (never a green)', async () => {
    const w = world()
    await restarted(w)
    w.mainState('main=signin')
    const before = w.clock()
    expect(await w.run('after', '--wait', '600')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'main')).toMatchObject({ ok: false })
    expect(w.report().checks.find((c) => c.name === 'main')?.detail).toContain('sign-in')
    expect(w.clock() - before).toBe(0)
  })

  test('Main still starting is waited for, then passes when it is running', async () => {
    const w = world()
    await restarted(w)
    w.mainState('main=starting')
    let polls = 0
    w.state.linger = 'yes'
    const orig = w.io.sleep
    w.io.sleep = async (ms) => {
      polls++
      if (polls === 3) w.mainState('main=running')
      await orig(ms)
    }
    expect(await w.run('after', '--wait', '600')).toBe(0)
    expect(polls).toBe(3)
  })

  test('Main up but its bridge not live is waited for, not a final fail, and passes once it clears', async () => {
    const w = world()
    await restarted(w)
    w.mainState('main=no_bridge')
    let polls = 0
    w.state.linger = 'yes'
    const orig = w.io.sleep
    w.io.sleep = async (ms) => {
      polls++
      if (polls === 3) w.mainState('main=running')
      await orig(ms)
    }
    expect(await w.run('after', '--wait', '600')).toBe(0)
    expect(polls).toBe(3)
  })

  test('Main never comes up: fails when the wait is over, and says it was still starting', async () => {
    const w = world()
    await restarted(w)
    w.mainState('main=starting')
    expect(await w.run('after', '--wait', '60')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'main')?.detail).toContain('starting')
  })

  test('no Main state file at all: fails (the supervisor never published)', async () => {
    const w = world()
    await restarted(w)
    rmSync(join(w.home, 'run', 'main-state'))
    expect(await w.run('after', '--wait', '0')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'main')?.ok).toBe(false)
  })

  test('a TASK that arrived but was never answered fails; one answered late is waited for', async () => {
    const w = world()
    await restarted(w)
    w.state.tasks = [{ id: 'm-1', at: T0 + 60_000, answered: false }]
    expect(await w.run('after', '--wait', '0')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'task')?.detail).toContain('not answered')
    const late = world()
    await restarted(late)
    late.state.tasks = [{ id: 'm-1', at: T0 + 60_000, answered: false }]
    const orig = late.io.sleep
    let n = 0
    late.io.sleep = async (ms) => {
      if (++n === 2) late.state.tasks = [{ id: 'm-1', at: T0 + 60_000, answered: true }]
      await orig(ms)
    }
    expect(await late.run('after', '--wait', '600')).toBe(0)
  })

  test('no TASK arrived since the arming: fails, saying to send one (a restart nobody tested is not a pass)', async () => {
    const w = world()
    await restarted(w)
    w.state.tasks = []
    expect(await w.run('after', '--wait', '0')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'task')?.detail).toContain('send one')
  })

  test('a TASK from before the arming is not this test’s', async () => {
    const w = world()
    await restarted(w)
    w.state.tasks = [{ id: 'old', at: T0 - 5_000, answered: true }]
    expect(await w.run('after', '--wait', '0')).toBe(1)
  })

  test('nothing armed: a manual run says so and fails; the boot unit’s --if-armed run does nothing and succeeds', async () => {
    const w = world()
    expect(await w.run('after')).toBe(1)
    expect(w.err.join('\n')).toContain('reboot-test before')
    expect(await w.run('after', '--if-armed')).toBe(0)
    expect(existsSync(w.reports)).toBe(false)
  })

  test('a second run after the report is written finds nothing armed (the boot unit runs once per arming)', async () => {
    const w = world()
    await restarted(w)
    expect(await w.run('after', '--wait', '0')).toBe(0)
    expect(await w.run('after', '--if-armed')).toBe(0)
    expect(readdirSync(w.reports)).toHaveLength(1)
  })
})

describe('reboot-test after: evidence from before the boot is not evidence (R1-4)', () => {
  test('a TASK that came in after the arming but before the boot does not make a pass', async () => {
    const w = world()
    await restarted(w)
    w.state.tasks = [{ id: 'early', at: T0 + 5_000, answered: true }]
    expect(await w.run('after', '--wait', '0')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'task')?.ok).toBe(false)
  })

  test('a TASK at the very second of the boot counts', async () => {
    const w = world()
    await restarted(w)
    w.state.tasks = [{ id: 'at-boot', at: T0 + 10_000, answered: true }]
    expect(await w.run('after', '--wait', '0')).toBe(0)
  })

  test('a state file written before the boot, even one that says running, is not Main now (false pass)', async () => {
    const w = world()
    await restarted(w)
    w.mainState('main=running', T0 + 1_000)
    expect(await w.run('after', '--wait', '0')).toBe(1)
    expect(w.report().checks.find((c) => c.name === 'main')?.detail).toContain('before the boot')
  })

  test('a stale “stopped” or “signin” from before the boot is waited past, and a fresh running passes (false fail)', async () => {
    for (const stale of ['main=stopped', 'main=signin']) {
      const w = world()
      await restarted(w)
      w.mainState(stale, T0 + 1_000)
      const orig = w.io.sleep
      let n = 0
      w.io.sleep = async (ms) => {
        if (++n === 2) w.mainState('main=running', T0 + 40_000)
        await orig(ms)
      }
      expect(await w.run('after', '--wait', '600')).toBe(0)
    }
  })

  test('a fresh “stopped” is still final: no waiting for it', async () => {
    const w = world()
    await restarted(w)
    w.mainState('main=stopped', T0 + 40_000)
    const before = w.clock()
    expect(await w.run('after', '--wait', '600')).toBe(1)
    expect(w.clock() - before).toBe(0)
  })

  test('with no boot time to compare against, it falls back on the arming time (nothing is invented)', async () => {
    const w = world()
    await restarted(w)
    w.state.bootTime = null
    w.mainState('main=running', T0 + 1_000)
    expect(await w.run('after', '--wait', '0')).toBe(0)
  })
})

describe('reboot-test after: which trigger held the distro (R1-7)', () => {
  const trigger = async (keepAlive: KeepAlive) => {
    const w = world()
    await restarted(w)
    w.state.keepAlive = keepAlive
    await w.run('after', '--wait', '0')
    return w.report().keepalive_trigger
  }
  test('startup, logon, a holder that does not say, and no holder', async () => {
    expect(await trigger({ held: true, pid: 1, trigger: 'startup' })).toBe('startup')
    expect(await trigger({ held: true, pid: 1, trigger: 'logon' })).toBe('logon')
    expect(await trigger({ held: true, pid: 1 })).toBe('unknown')
    expect(await trigger({ held: false })).toBe('none')
  })
})

describe('reboot-test unit', () => {
  test('rejects multiline values before printing a unit', async () => {
    const w = world({ machine: 'Box\nTwo' })
    expect(await w.run('unit')).toBe(2)
    expect(w.out).toHaveLength(0)
    expect(w.err.join(' ')).toMatch(/control|newline/)
  })

  test('keeps literal dollars in the machine name', async () => {
    const w = world({ machine: 'Box$2' })
    expect(await w.run('unit')).toBe(0)
    expect(w.out.join(' ')).toContain('Environment="TALOS_MACHINE=Box$2"')
  })

  test('prints a one-shot user unit that runs `after --if-armed` after the supervisor and the relay, with the machine name (the network-online.target entry is only checked as present: a user manager has no such target)', async () => {
    const w = world()
    expect(await w.run('unit')).toBe(0)
    const u = w.out.join('\n')
    expect(u).toContain('Type=oneshot')
    expect(u).toContain('After=default.target talos-supervisor.service talos-relay-local.service network-online.target')
    expect(u).toContain('Environment="TALOS_MACHINE=Box-2"')
    expect(u).toContain('reboot-test after --if-armed')
    expect(u).toContain('WantedBy=default.target')
  })
})

describe('`before` and an installed after-boot unit that is out of date (#2092)', () => {
  const installed = (w: ReturnType<typeof world>, text: string) => {
    mkdirSync(dirname(w.deps.installedUnitPath), { recursive: true })
    writeFileSync(w.deps.installedUnitPath, text)
  }
  const warned = (w: ReturnType<typeof world>) => w.err.filter((l) => /out of date/.test(l))

  test('an installed unit with the old text gets a warning with the refresh command, and the machine is still armed', async () => {
    const w = world()
    installed(w, rebootUnit(w.deps, w.home, 'Box-2').replace('After=default.target ', 'After='))
    expect(await w.run('before')).toBe(0)
    const l = warned(w)
    expect(l).toHaveLength(1)
    // The command writes where the unit was read from (XDG_CONFIG_HOME may move it), not a fixed ~/.config.
    expect(l[0]).toContain(
      `talos-app reboot-test unit > '${w.deps.installedUnitPath}' && systemctl --user daemon-reload`,
    )
    expect(existsSync(join(w.home, MARKER_FILE))).toBe(true)
  })

  test('an installed unit with the current text (as `unit` prints it into a file) gets no warning', async () => {
    const w = world()
    expect(await w.run('unit')).toBe(0)
    installed(w, `${w.out.join('\n')}\n`)
    w.out.length = 0
    expect(await w.run('before')).toBe(0)
    expect(warned(w)).toHaveLength(0)
  })

  test('no installed unit gives no warning', async () => {
    const w = world()
    expect(await w.run('before')).toBe(0)
    expect(warned(w)).toHaveLength(0)
  })
})

describe('the ledger’s answer to “was the TASK answered” (PeerLedger.tasksSince)', () => {
  const rec = (
    l: PeerLedger,
    r: { id: string; dir: 'in' | 'out'; label: 'TASK' | 'RESULT'; at: number; reply?: string },
  ) =>
    l.record({ id: r.id, peer: 'a-peer', dir: r.dir, label: r.label, chain: 0, in_reply_to: r.reply ?? null, at: r.at })

  test('answered only when a reply to it was delivered; a reply still queued, or none, is open', () => {
    const l = new PeerLedger(new Database(':memory:'))
    rec(l, { id: 't1', dir: 'in', label: 'TASK', at: 1000 })
    rec(l, { id: 't2', dir: 'in', label: 'TASK', at: 2000 })
    rec(l, { id: 't3', dir: 'in', label: 'TASK', at: 3000 })
    rec(l, { id: 'old', dir: 'in', label: 'TASK', at: 10 })
    l.queue({ id: 'r1', peer: 'a-peer', dir: 'out', label: 'RESULT', chain: 1, in_reply_to: 't1', at: 1500 }, '{}')
    l.queue({ id: 'r2', peer: 'a-peer', dir: 'out', label: 'RESULT', chain: 1, in_reply_to: 't2', at: 2500 }, '{}')
    l.finish('r1', 'sent')
    expect(l.tasksSince(500)).toEqual([
      { id: 't1', at: 1000, answered: true },
      { id: 't2', at: 2000, answered: false },
      { id: 't3', at: 3000, answered: false },
    ])
  })

  test('an inbound RESULT or an outbound TASK is no task of ours', () => {
    const l = new PeerLedger(new Database(':memory:'))
    rec(l, { id: 'x1', dir: 'in', label: 'RESULT', at: 1000 })
    rec(l, { id: 'x2', dir: 'out', label: 'TASK', at: 1000 })
    expect(l.tasksSince(0)).toEqual([])
  })
})
