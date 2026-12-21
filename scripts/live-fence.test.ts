// scripts/live-fence.sh against a fake HOME with launchctl and pgrep stubs on PATH. Nothing here runs the real launchctl or
// touches the real Talos install.

import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { timeFactor } from '../packages/testkit/src/time-factor.ts'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'live-fence.sh')
const RT = dirname(process.execPath) // where node is: the fence reads desktop.json with bun or node, never python
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Opt = { loaded?: boolean; marker?: boolean; env?: Record<string, string> }
function rig(o: Opt = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'lfence-')) // no link in the path: a case-changed spelling of it cannot be followed through one
  made.push(root)
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const wt = join(root, 'wt')
  const st = join(root, 'state') // the stubs read these files, so a test can change the "machine" mid-run
  for (const d of [home, bin, wt, st, join(home, 'Library/Application Support/Talos'), join(home, '.config/talos/app')])
    mkdirSync(d, { recursive: true })
  writeFileSync(join(home, 'Library/Application Support/Talos/desktop.json'), '{"secret":"do-not-print"}')
  spawnSync('git', ['init', '-q'], { cwd: wt })
  if (o.marker) writeFileSync(join(wt, '.git/talos-live'), 'a'.repeat(40))
  if (o.loaded) writeFileSync(join(st, 'pid'), '4242')
  writeFileSync(
    join(st, 'children'),
    '4243 bun apps/bridge/src/cli.ts supervise\n4300 claude --output-format stream-json\n',
  )
  writeFileSync(
    join(bin, 'launchctl'),
    `#!/bin/sh\necho "launchctl $*" >> "${st}/launchctl.log"\n[ "$1" = list ] || exit 9\n[ -f "${st}/pid" ] || exit 113\nprintf '{\\n\\t"PID" = %s;\\n}\\n' "$(cat "${st}/pid")"\n`,
  )
  writeFileSync(
    join(bin, 'pgrep'),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = -x ] && { [ -f "${st}/dialog" ] && echo 777; [ -f "${st}/dialog" ]; exit; }; done\nfor a in "$@"; do pat="$a"; done\ngrep -E "$pat" "${st}/children" | cut -d' ' -f1\n`,
  )
  for (const f of ['launchctl', 'pgrep']) chmodSync(join(bin, f), 0o755)
  const run = (cmd: string[], env: Record<string, string> = {}) =>
    spawnSync('bash', [SCRIPT, '--', ...cmd], {
      cwd: wt,
      encoding: 'utf8',
      env: { PATH: `${bin}:${RT}:/usr/bin:/bin`, HOME: home, TALOS_LIVE_CLONE: join(root, 'none'), ...o.env, ...env },
    })
  return { root, home, wt, st, bin, run }
}

describe('live-fence.sh', () => {
  it('no live install: just runs the command and passes its exit status', () => {
    const r = rig()
    const ok = r.run(['sh', '-c', 'echo hi'])
    expect(ok.status).toBe(0)
    expect(ok.stdout).toBe('hi\n')
    expect(r.run(['sh', '-c', 'exit 3']).status).toBe(3)
    // a worker flag is only a problem when there is something to break
    expect(r.run(['true'], { TALOS_APP_BRIDGE: '1' }).status).toBe(0)
  })

  it('no live install: marks the run fenced, so a script that re-runs itself under the fence does not loop', () => {
    const x = rig().run(['sh', '-c', 'echo "$TALOS_LIVE_FENCE_ACTIVE"'])
    expect(x.stdout).toBe('1\n')
  })

  it('TALOS_LIVE_FENCE_NO_LOCK=1 (ci-local runs steps at once) lets two runs share a worktree', async () => {
    const r = rig({ loaded: true })
    const first = spawn('bash', [SCRIPT, '--', 'sleep', '60'], {
      cwd: r.wt,
      env: {
        PATH: `${r.bin}:${RT}:/usr/bin:/bin`,
        HOME: r.home,
        TALOS_LIVE_CLONE: join(r.root, 'none'),
        TALOS_LIVE_FENCE_NO_LOCK: '1',
      },
    })
    await new Promise((ok) => setTimeout(ok, 500)) // timing-ok: only lets the first run start; the assertion holds at any speed
    expect(r.run(['true'], { TALOS_LIVE_FENCE_NO_LOCK: '1' }).status).toBe(0)
    first.kill('SIGTERM')
    await new Promise((ok) => first.on('exit', ok))
  })

  it('usage: no command is 64', () => {
    expect(rig().run([]).status).toBe(64)
  })

  it('live (launchd loaded): refuses the real home, the bridge flag, worker vars and GUI tests; the command never runs', () => {
    const r = rig({ loaded: true })
    const marker = join(r.root, 'ran')
    const cases: Record<string, string>[] = [
      { TALOS_APP_HOME: join(r.home, '.config/talos/app') },
      { TALOS_APP_HOME: join(r.home, '.config/talos/app/') },
      { TALOS_HOME: join(r.home, 'Library/Application Support/Talos') },
      { TALOS_APP_BRIDGE: '1' },
      { TALOS_APP_WORKER_NONCE: 'abc' },
      { TALOS_APP_WORKER_THREAD: 'talos' },
      { TALOS_GUI_TESTS: '1' },
    ]
    for (const env of cases) {
      const x = r.run(['touch', marker], env)
      expect(x.status, JSON.stringify(env)).toBe(65)
      expect(x.stderr).toContain('REFUSED')
      expect(existsSync(marker)).toBe(false)
    }
  })

  it('live: a scratch home and TALOS_APP_BRIDGE=0 are fine; TALOS_LIVE_FENCE_OK=1 overrides a refusal', () => {
    const r = rig({ loaded: true })
    expect(r.run(['true'], { TALOS_APP_HOME: join(r.root, 'scratch'), TALOS_APP_BRIDGE: '0' }).status).toBe(0)
    expect(r.run(['true'], { TALOS_GUI_TESTS: '1', TALOS_LIVE_FENCE_OK: '1' }).status).toBe(0)
  })

  it('live by the clone marker alone (launchd not loaded) also fences', () => {
    const r = rig({ marker: true })
    expect(r.run(['true'], { TALOS_APP_BRIDGE: '1' }).status).toBe(65)
    expect(r.run(['true']).status).toBe(0)
  })

  it('an unchanged live install: the command runs, status passes through, nothing alerts, the lock is gone', () => {
    const r = rig({ loaded: true })
    const x = r.run(['sh', '-c', 'echo out; exit 5'])
    expect(x.status).toBe(5)
    expect(x.stdout).toBe('out\n')
    expect(x.stderr).not.toContain('ALERT')
    expect(existsSync(join(r.wt, '.git/live-fence.lock'))).toBe(false)
  })

  const mut = (n: string, f: (r: ReturnType<typeof rig>) => string) => [n, f] as const
  it.each([
    mut('the launchd job is booted out', (r) => `rm "${r.st}/pid"`),
    mut('the app config changes', (r) => `echo x >> "${r.home}/Library/Application Support/Talos/desktop.json"`),
  ])('ALERT (exit 67) when %s, with restore steps and never the config contents', (_n, mutate) => {
    const r = rig({ loaded: true })
    const x = r.run(['sh', '-c', mutate(r)])
    expect(x.status).toBe(67)
    expect(x.stderr).toContain('ALERT')
    expect(x.stderr).toContain('launchctl kickstart -k gui/')
    expect(x.stderr).toContain('com.talos.supervise')
    expect(x.stderr).not.toContain('do-not-print')
    expect(readFileSync(join(r.st, 'launchctl.log'), 'utf8')).not.toMatch(/kickstart|bootout|bootstrap/) // it only reads
  })

  it.each([
    mut('the launchd job restarts under a new pid', (r) => `echo 5000 > "${r.st}/pid"`),
    mut('the bridge process is replaced', (r) => `echo '9999 bun apps/bridge/src/server.ts' > "${r.st}/children"`),
    mut(
      'the bridge is a grandchild elsewhere (found by its command line, not as a child)',
      (r) => `echo '777 bun /x/apps/bridge/src/cli.ts supervise' > "${r.st}/children"`,
    ),
    mut('a password dialog appears (the owner answering Touch ID)', (r) => `touch "${r.st}/dialog"`),
  ])('only a warning, the command status stands, when %s', (_n, mutate) => {
    const r = rig({ loaded: true })
    const x = r.run(['sh', '-c', `${mutate(r)}; exit 4`])
    expect(x.status).toBe(4)
    expect(x.stderr).toContain('warning (not a failure)')
    expect(x.stderr).not.toContain('ALERT')
  })

  it('a churning non-bridge child of the launchd job (an agent) is not a change', () => {
    const r = rig({ loaded: true })
    const x = r.run([
      'sh',
      '-c',
      `echo '4243 bun apps/bridge/src/cli.ts' > "${r.st}/children"; echo '5555 claude' >> "${r.st}/children"`,
    ])
    expect(x.status).toBe(0)
    expect(x.stderr).not.toContain('ALERT')
  })

  it('refuses a second run in the same worktree', async () => {
    const r = rig({ loaded: true })
    const first = spawn('bash', [SCRIPT, '--', 'sleep', '60'], {
      cwd: r.wt,
      env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: join(r.root, 'none') },
    })
    // The script snapshots the install (node, pgrep, launchctl) before it takes the lock: under a full gate that takes seconds.
    const until = Date.now() + 20_000 * timeFactor()
    while (Date.now() < until && !existsSync(join(r.wt, '.git/live-fence.lock/pid')))
      await new Promise((ok) => setTimeout(ok, 50))
    expect(existsSync(join(r.wt, '.git/live-fence.lock/pid'))).toBe(true)
    const second = r.run(['true'])
    expect(second.status).toBe(66)
    expect(second.stderr).toContain('already going in this worktree')
    first.kill('SIGTERM')
    await new Promise((ok) => first.on('exit', ok))
  })

  it('takes over a lock whose holder is dead', () => {
    const r = rig({ loaded: true })
    mkdirSync(join(r.wt, '.git/live-fence.lock'))
    writeFileSync(join(r.wt, '.git/live-fence.lock/pid'), '2147483646')
    expect(r.run(['true']).status).toBe(0)
  })

  it('nested under an outer fence it passes straight through', () => {
    const r = rig({ loaded: true })
    expect(r.run(['true'], { TALOS_LIVE_FENCE_ACTIVE: '1', TALOS_APP_BRIDGE: '1' }).status).toBe(0)
  })

  it('refuses spellings of the real home: app/., app//, .., other case, a symlink; and a custom home named in desktop.json', () => {
    const r = rig({ loaded: true })
    const app = join(r.home, '.config/talos/app')
    symlinkSync(app, join(r.root, 'link'))
    for (const v of [
      `${app}/.`,
      `${app}//`,
      `${app}/x/..`,
      app.toUpperCase(),
      join(r.root, 'link'),
      '~/.config/talos/app',
    ]) {
      const x = r.run(['true'], { TALOS_APP_HOME: v, HOME: r.home })
      expect(x.status, v).toBe(65)
    }
    const custom = join(r.root, 'custom-live')
    mkdirSync(custom)
    writeFileSync(
      join(r.home, 'Library/Application Support/Talos/desktop.json'),
      JSON.stringify({ env: { TALOS_APP_HOME: custom } }),
    )
    expect(r.run(['true'], { TALOS_APP_HOME: `${custom}/.` }).status).toBe(65)
    expect(r.run(['true'], { TALOS_APP_HOME: join(r.root, 'other') }).status).toBe(0)
  })

  it('library mode runs a shell function in the same shell, fenced', () => {
    const r = rig({ loaded: true })
    const script = `. "${SCRIPT}"; f() { echo "in f $1"; return 3; }; live_fence_run f a; echo "rc=$?"`
    const ok = spawnSync('bash', ['-c', script], {
      cwd: r.wt,
      encoding: 'utf8',
      env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: '/none' },
    })
    expect(ok.stdout).toBe('in f a\nrc=3\n')
    const bad = spawnSync('bash', ['-c', script], {
      cwd: r.wt,
      encoding: 'utf8',
      env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: '/none', TALOS_GUI_TESTS: '1' },
    })
    expect(bad.stdout).toBe('rc=65\n')
  })

  it('ci-local run() fences the step functions (step_vitest and the others), not just literal commands', () => {
    const r = rig({ loaded: true })
    const src = readFileSync(join(dirname(SCRIPT), 'ci-local.sh'), 'utf8')
    const fn = /^run\(\) \{.*?^\}\n/ms.exec(src)?.[0] ?? ''
    expect(fn).toContain('step_vitest')
    for (const name of [
      'step_vitest',
      'step_bun_rest',
      'step_bun_schedules',
      'step_contract',
      'step_sandbox_workers',
    ]) {
      const script = `ROOT="${dirname(dirname(SCRIPT))}"; ${fn}\n${name}() { echo RAN; }; L=$(mktemp); run "$L" ${name}; echo "rc=$?"; cat "$L"`
      const x = spawnSync('bash', ['-c', script], {
        cwd: r.wt,
        encoding: 'utf8',
        env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: '/none', TALOS_APP_BRIDGE: '1' },
      })
      expect(x.stdout, name).toContain('rc=65')
      expect(x.stdout, name).toContain('REFUSED')
      expect(x.stdout, name).not.toContain('RAN')
    }
  })

  it('gate: only test steps are fenced (tstep/swift tests/gate-push); typecheck and lint stay on plain twrap; a 67 is never excused', () => {
    const dir = dirname(SCRIPT)
    const gate = readFileSync(join(dir, 'gate.sh'), 'utf8')
    expect(gate).toMatch(/step typecheck twrap /)
    expect(gate).toMatch(/step lint twrap /)
    expect(readFileSync(join(dir, 'gate-excuse.sh'), 'utf8')).toMatch(/"\$rc" = 67/)
    const h = `step() { shift; "$@"; }; say() { :; }; refuse() { echo "REFUSE: $1"; exit 9; }; excuse_check() { echo EXCUSE-ASKED; return 0; }
      ftwrap() { return 67; }; . "${join(dir, 'gate-excuse.sh')}"; GATE_EXCUSE_MAIN=/x GATE_EXCUSE_OUT=/y tstep "tests (x)" true`
    const x = spawnSync('bash', ['-c', h], { encoding: 'utf8' })
    expect(x.stdout).toContain('REFUSE: tests (x): the live-install fence raised an ALERT')
    expect(x.stdout).not.toContain('EXCUSE-ASKED')
  })

  it('TERM goes to the child before the lock is released', async () => {
    const r = rig({ loaded: true })
    const out = join(r.root, 'term.out')
    // the child says when its trap is set: a TERM that lands before it would kill the child without the line (seen under load)
    const ready = join(r.root, 'term.ready')
    const first = spawn(
      'bash',
      [
        SCRIPT,
        '--',
        'bash',
        '-c',
        `trap 'echo got-term > "${out}"; exit 0' TERM; : > "${ready}"; i=0; while [ $i -lt 200 ]; do i=$((i+1)); sleep 0.1; done`,
      ],
      {
        cwd: r.wt,
        env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: '/none' },
      },
    )
    for (let i = 0; i < 200 && !(existsSync(join(r.wt, '.git/live-fence.lock/pid')) && existsSync(ready)); i++)
      await new Promise((ok) => setTimeout(ok, 50))
    first.kill('SIGTERM')
    await new Promise((ok) => first.on('exit', ok))
    expect(readFileSync(out, 'utf8')).toBe('got-term\n')
    expect(existsSync(join(r.wt, '.git/live-fence.lock'))).toBe(false)
  })

  it('stale-lock takeover is atomic: of several runs that find a dead lock at once, one wins and the rest are refused', () => {
    const r = rig({ loaded: true })
    mkdirSync(join(r.wt, '.git/live-fence.lock'))
    writeFileSync(join(r.wt, '.git/live-fence.lock/pid'), '2147483646')
    const script = `. "${SCRIPT}"; for i in 1 2 3 4 5 6; do (lf_take_lock "${join(r.wt, '.git/live-fence.lock')}" 2>/dev/null && { echo WON; sleep 2; }) & done; wait`
    const x = spawnSync('bash', ['-c', script], {
      cwd: r.wt,
      encoding: 'utf8',
      env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home },
    })
    expect(x.stdout.match(/WON/g)?.length).toBe(1)
  })

  it('works from a subfolder of the worktree (the swift steps run in apps/desktop): the lock and marker are found', () => {
    const r = rig({ marker: true })
    mkdirSync(join(r.wt, 'sub'))
    const x = spawnSync('bash', [SCRIPT, '--', 'sh', '-c', `echo "$TALOS_APP_BRIDGE"`], {
      cwd: join(r.wt, 'sub'),
      encoding: 'utf8',
      env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: '/none', TALOS_APP_BRIDGE: '1' },
    })
    expect(x.status).toBe(65) // the marker was found from the subfolder
    const ok = spawnSync('bash', [SCRIPT, '--', 'true'], {
      cwd: join(r.wt, 'sub'),
      encoding: 'utf8',
      env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: '/none' },
    })
    expect(ok.status).toBe(0)
    expect(ok.stderr).toBe('')
    expect(existsSync(join(r.wt, '.git/live-fence.lock'))).toBe(false)
  })

  it("library mode leaves the caller's own variables alone (gate.sh's swift_limited reads its caller's `lock` array)", () => {
    const r = rig({ loaded: true })
    const script = `. "${SCRIPT}"; g() { echo "lock=\${lock[*]} rc=$rc bad=$bad"; }; h() { local lock=(a b) rc=1 bad=2; live_fence_run g; }; h`
    const x = spawnSync('bash', ['-c', script], {
      cwd: r.wt,
      encoding: 'utf8',
      env: { PATH: `${r.bin}:${RT}:/usr/bin:/bin`, HOME: r.home, TALOS_LIVE_CLONE: '/none' },
    })
    expect(x.stdout).toBe('lock=a b rc=1 bad=2\n')
  })

  it('a runtime save by the app (session.*, conversation_seen, launch seal, key order) is no alert; a real setting change is 67', () => {
    const r = rig({ loaded: true })
    const cfg = join(r.home, 'Library/Application Support/Talos/desktop.json')
    writeFileSync(
      cfg,
      JSON.stringify({
        v: 1,
        auto_restart: true,
        session: { id: 'a', conversation_seen: null },
        confirmed_launch: 'x',
      }),
    )
    const save = `printf '%s' '{"confirmed_launch":"y","launch_trust":2,"auto_restart":true,"v":1,"session":{"conversation_seen":"b","id":"b","previous_ids":["a"]}}' > "${cfg}"`
    const x = r.run(['sh', '-c', save])
    expect(x.status).toBe(0)
    expect(x.stderr).not.toContain('ALERT')
    const y = r.run(['sh', '-c', `printf '%s' '{"v":1,"auto_restart":false,"session":{"id":"a"}}' > "${cfg}"`])
    expect(y.status).toBe(67)
    expect(y.stderr).toContain('config_sha256')
    expect(y.stderr).not.toContain('auto_restart')
  })

  it('fails closed: with desktop.json there and no bun or node, a live run is refused; python is never run', () => {
    const r = rig({ loaded: true })
    for (const f of ['bun', 'node']) symlinkSync(process.execPath, join(r.root, f)) // not on the PATH below
    // the system folders with bun and node left out: a runner can have node in /usr/bin (apt), which must not count
    const sys = join(r.root, 'sys')
    mkdirSync(sys)
    for (const d of ['/usr/bin', '/bin'])
      for (const f of readdirSync(d))
        if (!/^(bun|node|nodejs)$/.test(f) && !existsSync(join(sys, f))) symlinkSync(join(d, f), join(sys, f))
    const x = spawnSync('bash', [SCRIPT, '--', 'true'], {
      cwd: r.wt,
      encoding: 'utf8',
      env: { PATH: `${r.bin}:${sys}`, HOME: r.home, TALOS_LIVE_CLONE: '/none' },
    })
    expect(x.status).toBe(65)
    expect(x.stderr).toContain('fail closed')
    expect(readFileSync(SCRIPT, 'utf8')).not.toMatch(/\bpython3?\b\s+-/)
    // a path it cannot resolve is refused too
    const dir = join(r.root, 'locked')
    mkdirSync(join(dir, 'in'), { recursive: true })
    chmodSync(dir, 0o000)
    const y = r.run(['true'], { TALOS_APP_HOME: join(dir, 'in') })
    chmodSync(dir, 0o755)
    expect(y.status).toBe(65)
  })
})
