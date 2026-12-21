// `talos-app reboot-test before|after|unit`: the restart check for a machine that runs Talos unattended (docs/linux/REBOOT-TEST.md).
//   before  records this machine's state and arms a marker (run/reboot-test.json under the Talos home).
//   after   (run by a one-shot systemd user unit after boot, or by hand) checks that the machine really restarted, lingering is on,
//           the supervisor and the local relay run, Main is up and not at a sign-in screen, and a TASK that came in since the
//           arming was answered; writes a JSON report; uses the marker up. It waits for what is still coming up, and not for what
//           cannot change (a sign-in screen, a boot that never happened).
//   unit    prints the one-shot unit. Nothing here installs or enables a unit, and nothing reboots.
// The machine's name is TALOS_MACHINE and nothing else: neither phase runs without it.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CliIO } from './cli-main.ts'
import { type BridgeEnv, paths } from './config.ts'
import { type KeepAlive, readKeepAlive, readLinger } from './doctor-wsl.ts'
import { writeFileAtomic } from './fsutil.ts'
import { openHistory } from './history-store.ts'
import { PeerLedger } from './peer/ledger.ts'
import { systemdEnvLine, systemdWord } from './relay-local-systemd.ts'
import { MAIN_STATE_FILE } from './supervisor/main-state.ts'

export const MARKER_FILE = join('run', 'reboot-test.json')
const DONE_FILE = join('run', 'reboot-test.done.json')
const SUPERVISOR_UNIT = 'talos-supervisor.service'
const RELAY_UNIT = 'talos-relay-local.service'
const POLL_MS = 10_000
const DEFAULT_WAIT_S = 600

/** What the checks read about the machine, each replaceable in tests. */
export type RebootProbes = {
  /** /proc/sys/kernel/random/boot_id: a new value means the kernel restarted. */
  bootId(): string | null
  linger(): 'yes' | 'no' | null
  /** When the kernel started (ms, /proc/stat btime): nothing older than this is evidence of the restart. Null: not known. */
  bootTimeMs(): number | null
  /** What holds the WSL distro, and which trigger started it (doctor-wsl.ts readKeepAlive). */
  keepAlive(): KeepAlive
  /** `systemctl --user is-active <unit>`: true active, false anything else, null when systemctl could not say. */
  unitActive(unit: string): Promise<boolean | null>
  /** The TASKs received since this time (ms) and whether a reply to each was delivered (peer/ledger.ts tasksSince). */
  tasks(sinceMs: number): Array<{ id: string; at: number; answered: boolean }>
}

export type RebootDeps = {
  probes: RebootProbes
  /** TALOS_MACHINE. */
  machine: string | undefined
  /** Where the report goes (~/Talos-shared/reviews/reboot-test). */
  reportDir: string
  /** What the printed unit runs. */
  unit: { bun: string; cli: string }
  /** Where the owner installs the one-shot unit (~/.config/systemd/user/talos-reboot-test.service, or under XDG_CONFIG_HOME). */
  installedUnitPath: string
}

type Check = { name: string; ok: boolean; detail: string; final?: boolean }
type Marker = {
  v: 1
  machine: string
  armed_at: number
  boot_id: string | null
  before: { linger: string; supervisor: string; relay_local: string; main: string }
}

const word = (b: boolean | null) => (b === null ? 'unknown' : b ? 'active' : 'not active')

/** Main's state line and when the file was written (ms); null when there is none. */
function readMain(home: string): { line: string; at: number } | null {
  try {
    const f = join(home, MAIN_STATE_FILE)
    const line = readFileSync(f, 'utf8').split('\n')[0]?.trim()
    return line ? { line, at: statSync(f).mtimeMs } : null
  } catch {
    return null
  }
}

/** One look at everything `after` checks. `final` marks a failure that waiting cannot change. */
async function evaluate(m: Marker, home: string, p: RebootProbes): Promise<Check[]> {
  const out: Check[] = []
  const boot = p.bootId()
  const restarted = boot !== null && boot !== m.boot_id
  out.push({
    name: 'rebooted',
    ok: restarted,
    final: true,
    detail: restarted
      ? 'the kernel restarted since the arming'
      : boot === null
        ? 'the boot id could not be read'
        : 'this machine has not restarted since the arming (same boot id)',
  })
  const linger = p.linger()
  out.push({
    name: 'linger',
    ok: linger === 'yes',
    final: true,
    detail:
      linger === 'yes'
        ? 'on: user services run without a login'
        : `${linger === 'no' ? 'off' : 'unknown'}: the user services do not start at boot. Run: loginctl enable-linger "$USER"`,
  })
  for (const [name, unit] of [
    ['supervisor', SUPERVISOR_UNIT],
    ['relay-local', RELAY_UNIT],
  ] as const) {
    const active = await p.unitActive(unit)
    out.push({ name, ok: active === true, detail: `${unit} is ${word(active)}` })
  }
  // what the supervisor wrote before this boot says nothing about this boot: a file older than it is waited past, never believed
  const bootMs = p.bootTimeMs()
  const main = readMain(home)
  const stale = main !== null && bootMs !== null && main.at < bootMs
  const line = stale ? null : (main?.line ?? null)
  if (stale)
    out.push({
      name: 'main',
      ok: false,
      detail: 'the Main state on disk was written before the boot: waiting for the supervisor to write a new one',
    })
  else if (line === 'main=running') out.push({ name: 'main', ok: true, detail: 'Main is running' })
  else if (line === null || line === 'main=starting' || line === 'main=no_bridge')
    out.push({
      name: 'main',
      ok: false,
      detail:
        line === null
          ? 'no Main state published yet'
          : line === 'main=starting'
            ? 'Main is still starting'
            : 'Main is up but its bridge is not live yet (it clears by itself)',
    })
  else if (line === 'main=signin')
    out.push({
      name: 'main',
      ok: false,
      final: true,
      detail: 'Main sits at the Claude Code sign-in screen: a person must sign in',
    })
  else out.push({ name: 'main', ok: false, final: true, detail: `Main reads ${line}` })
  // a TASK that came in before the machine went down was answered by the machine as it was, not by the one that came back
  const tasks = p.tasks(Math.max(m.armed_at, bootMs ?? 0))
  const open = tasks.filter((t) => !t.answered)
  if (tasks.length === 0)
    out.push({
      name: 'task',
      ok: false,
      detail: 'no TASK has arrived since the arming: send one to this machine while it restarts, then run this again',
    })
  else if (open.length > 0)
    out.push({
      name: 'task',
      ok: false,
      detail: `${open.length} of ${tasks.length} TASK(s) received are not answered yet`,
    })
  else out.push({ name: 'task', ok: true, detail: `${tasks.length} TASK(s) received since the arming, all answered` })
  return out
}

function parseFlags(args: string[]): { wait: number; ifArmed: boolean; reportDir?: string; bad?: string } {
  const f: { wait: number; ifArmed: boolean; reportDir?: string; bad?: string } = {
    wait: DEFAULT_WAIT_S,
    ifArmed: false,
  }
  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (a === '--if-armed') f.ifArmed = true
    else if (a === '--wait') {
      const n = Number(args[++i])
      if (!Number.isInteger(n) || n < 0 || n > 3600) return { ...f, bad: '--wait takes whole seconds, 0 to 3600' }
      f.wait = n
    } else if (a === '--report-dir') {
      const d = args[++i]
      if (!d) return { ...f, bad: '--report-dir needs a folder' }
      f.reportDir = d
    } else return { ...f, bad: `unknown option ${a}` }
  }
  return f
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

export function rebootUnit(d: RebootDeps, home: string, machine: string): string {
  return `[Unit]
Description=Talos reboot test (after the restart)
# default.target is listed on purpose: a target waits on every unit it wants unless that unit already orders itself after the
# target. The supervisor orders itself after default.target, and this unit waits on the supervisor, so without this line
# systemd finds an ordering cycle at boot and deletes this unit's start job.
After=default.target ${SUPERVISOR_UNIT} ${RELAY_UNIT} network-online.target

[Service]
Type=oneshot
${systemdEnvLine('TALOS_MACHINE', machine)}
${systemdEnvLine('TALOS_APP_HOME', home)}
ExecStart=${systemdWord('bun', d.unit.bun)} ${systemdWord('cli', d.unit.cli)} reboot-test after --if-armed --wait ${DEFAULT_WAIT_S}
TimeoutStartSec=${DEFAULT_WAIT_S + 120}

[Install]
WantedBy=default.target
`
}

/** A warning when the owner's installed unit differs from what `unit` prints now (nothing regenerates it); undefined otherwise. */
function staleInstalledUnit(d: RebootDeps, home: string, machine: string): string | undefined {
  let have: string
  try {
    have = readFileSync(d.installedUnitPath, 'utf8')
  } catch {
    return undefined
  }
  let want: string
  try {
    want = rebootUnit(d, home, machine)
  } catch {
    return undefined
  }
  if (have.trim() === want.trim()) return undefined
  // The path the unit was read from (XDG_CONFIG_HOME may move it), single-quoted for the shell.
  const to = `'${d.installedUnitPath.replaceAll("'", "'\\''")}'`
  return `talos-app reboot-test: the installed after-boot unit is out of date (an old one can fail to start at boot); refresh it with: talos-app reboot-test unit > ${to} && systemctl --user daemon-reload`
}

export async function cmdRebootTest(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  deps: RebootDeps = defaultRebootDeps(env),
): Promise<number> {
  const sub = args[0]
  if (sub !== 'before' && sub !== 'after' && sub !== 'unit') {
    io.err('talos-app reboot-test: before, after [--wait S] [--if-armed] [--report-dir D], or unit')
    return 2
  }
  const f = parseFlags(args)
  if (f.bad) {
    io.err(`talos-app reboot-test: ${f.bad}`)
    return 2
  }
  const machine = deps.machine?.trim()
  if (!machine || !slug(machine)) {
    io.err('talos-app reboot-test: TALOS_MACHINE is not set; it names this machine in the report (it is never guessed)')
    return 2
  }
  const markerPath = join(env.home, MARKER_FILE)
  if (sub === 'unit') {
    try {
      io.out(rebootUnit(deps, env.home, machine))
      return 0
    } catch (e) {
      io.err(`talos-app reboot-test: ${(e as Error).message}`)
      return 2
    }
  }
  const p = deps.probes
  if (sub === 'before') {
    const state = {
      linger: p.linger() ?? 'unknown',
      supervisor: word(await p.unitActive(SUPERVISOR_UNIT)),
      relay_local: word(await p.unitActive(RELAY_UNIT)),
      main: readMain(env.home)?.line ?? 'none',
    }
    const stale = staleInstalledUnit(deps, env.home, machine)
    if (stale) io.err(stale)
    const marker: Marker = { v: 1, machine, armed_at: io.now(), boot_id: p.bootId(), before: state }
    mkdirSync(join(env.home, 'run'), { recursive: true })
    writeFileAtomic(markerPath, `${JSON.stringify(marker)}\n`, 0o600)
    if (state.linger !== 'yes')
      io.err('talos-app reboot-test: lingering is off, so the user services will not start at boot')
    for (const [unit, s] of [
      [SUPERVISOR_UNIT, state.supervisor],
      [RELAY_UNIT, state.relay_local],
    ] as const)
      if (s !== 'active') io.err(`talos-app reboot-test: ${unit} is not active before the restart`)
    io.out(`Armed for ${machine}. Next:`)
    io.out(
      '  1. Install the one-shot unit if it is not there (talos-app reboot-test unit), or plan to run `after` by hand.',
    )
    io.out('  2. Restart the machine. While it is down, send it a TASK from another machine (it queues at the sender).')
    io.out('  3. After boot: talos-app reboot-test after   (the unit does this itself)')
    return 0
  }
  // after
  let marker: Marker
  try {
    marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Marker
  } catch {
    if (f.ifArmed) return 0
    io.err('talos-app reboot-test: nothing is armed; run `talos-app reboot-test before` first')
    return 1
  }
  const started = io.now()
  let checks = await evaluate(marker, env.home, p)
  while (checks.some((c) => !c.ok) && !checks.some((c) => !c.ok && c.final) && io.now() - started < f.wait * 1000) {
    await io.sleep(POLL_MS)
    checks = await evaluate(marker, env.home, p)
  }
  const ok = checks.every((c) => c.ok)
  const bootNow = p.bootTimeMs()
  const keep = p.keepAlive()
  const finished = io.now()
  const report = {
    v: 1,
    machine,
    ok,
    armed_at: new Date(marker.armed_at).toISOString(),
    finished_at: new Date(finished).toISOString(),
    waited_s: Math.round((finished - started) / 1000),
    boot_before: marker.boot_id,
    boot_after: p.bootId(),
    boot_time: bootNow === null ? null : new Date(bootNow).toISOString(),
    keepalive_trigger: keep.held ? (keep.trigger ?? 'unknown') : 'none',
    before: marker.before,
    checks: checks.map(({ name, ok: o, detail }) => ({ name, ok: o, detail })),
  }
  const dir = f.reportDir ?? deps.reportDir
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${new Date(finished).toISOString().slice(0, 10)}-${slug(machine)}.json`)
  writeFileAtomic(file, `${JSON.stringify(report, null, 2)}\n`, 0o644)
  // used up: the boot unit runs at every boot, and only the first one after an arming counts
  if (existsSync(markerPath)) renameSync(markerPath, join(env.home, DONE_FILE))
  for (const c of checks) io.out(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`)
  io.out(ok ? `reboot test passed for ${machine}` : `reboot test FAILED for ${machine}`)
  return ok ? 0 : 1
}

async function systemctlActive(unit: string): Promise<boolean | null> {
  try {
    const p = Bun.spawn(['systemctl', '--user', 'is-active', unit], {
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
      timeout: 15_000,
    })
    const out = (await new Response(p.stdout as ReadableStream).text()).trim()
    await p.exited
    return out === '' ? null : out === 'active'
  } catch {
    return null
  }
}

export function defaultRebootDeps(env: BridgeEnv): RebootDeps {
  return {
    probes: {
      bootId: () => {
        try {
          return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null
        } catch {
          return null
        }
      },
      linger: readLinger,
      bootTimeMs: () => {
        try {
          const t = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]
          return t ? Number(t) * 1000 : null
        } catch {
          return null
        }
      },
      keepAlive: () => readKeepAlive(),
      unitActive: systemctlActive,
      tasks: (since) => {
        const db = paths(env.home).historyDb
        if (!existsSync(db)) return []
        const h = openHistory(db)
        try {
          return new PeerLedger(h.db).tasksSince(since)
        } finally {
          h.close()
        }
      },
    },
    machine: process.env.TALOS_MACHINE,
    reportDir: process.env.TALOS_REBOOT_REPORT_DIR || join(homedir(), 'Talos-shared', 'reviews', 'reboot-test'),
    installedUnitPath: join(
      process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
      'systemd/user/talos-reboot-test.service',
    ),
    unit: { bun: process.execPath, cli: join(dirname(fileURLToPath(import.meta.url)), 'cli.ts') },
  }
}
