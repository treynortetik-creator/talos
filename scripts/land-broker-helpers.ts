// The land broker's sandbox (land-broker.test.ts): a bare origin, the broker's checkout, the machine that pushes finished branches, and a stand-in
// gate. The base repository is made once and cloned for each test.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'
import { RULES } from './personal-watch-fixture'
import { spawnAsync } from './run-async.ts'
import { spaceFreeTmp } from './space-free-tmp.ts'

export const here = dirname(fileURLToPath(import.meta.url))
export const BROKER = join(here, 'land-broker.sh')
vi.setConfig({ testTimeout: scaled(90_000), hookTimeout: scaled(90_000) })
export const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** The stand-in gate: --push is the real gate-push.sh; everything else is written down, then does what the test's files say. */
export const STUB_GATE = `#!/bin/bash
if [ "$1" = --push ]; then shift; exec bash "$(dirname "$0")/gate-push.sh" "$@"; fi
case " $* " in
  *" --plan "*) if [ -f "$STUB_CTL/plan" ]; then cat "$STUB_CTL/plan"; else echo typecheck; fi; exit 0 ;;
  *" --readers "*) exit 0 ;;
esac
echo "gate $*" >> "$STUB_CTL/gate.log"
env > "$STUB_CTL/gate-env"
case " $* " in *" --checks-only "*) exit 0 ;; esac
if [ -f "$STUB_CTL/during" ]; then cmd="$(cat "$STUB_CTL/during")"; rm -f "$STUB_CTL/during"; sh -c "$cmd"; fi
if [ -f "$STUB_CTL/fail" ]; then cat "$STUB_CTL/fail"; exit 1; fi
exit 0
`

/** Runs a shell line in a folder (the stand-in machines' own pushes). */
export const execSyncIn = (cwd: string, line: string) => {
  const r = spawnSync('sh', ['-c', line], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${line}: ${r.stderr}`)
}

const T0 = 1_760_000_000 // commit times of the ready refs: older first

// Every case clones this fixed base into its own writable bare origin.
let seed: string | undefined

export function fixture(extraEnv: Record<string, string> = {}) {
  const T = mkdtempSync(join(spaceFreeTmp(), 'lb-'))
  dirs.push(T)
  const p = (...a: string[]) => join(T, ...a)
  const home = p('home')
  const ctl = p('ctl')
  for (const d of [home, ctl]) mkdirSync(d, { recursive: true })
  writeFileSync(
    join(home, '.gitconfig'),
    '[user]\n\tname = Alex Example\n\temail = alex@example.com\n[protocol "file"]\n\tallow = always\n[init]\n\tdefaultBranch = main\n[maintenance]\n\tauto = false\n',
  )
  writeFileSync(p('list.txt'), RULES)
  const posts = p('posts.log')
  writeFileSync(
    p('post.sh'),
    `#!/bin/sh\nprintf '%s|%s|%s\\n' "$LAND_BROKER_KIND" "$LAND_BROKER_SILENT" "$1" >> '${posts}'\n`,
  )
  const env = gateTestEnv({
    HOME: home,
    TALOS_MACHINE: 'delphi',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Alex Example',
    GIT_AUTHOR_EMAIL: 'alex@example.com',
    GIT_COMMITTER_NAME: 'Alex Example',
    GIT_COMMITTER_EMAIL: 'alex@example.com',
    LAND_BROKER_REPO: p('repo'),
    LAND_BROKER_WT_ROOT: p('wt'),
    LAND_BROKER_STATE: p('state'),
    LAND_BROKER_APPROVE_DIR: p('approve'),
    LAND_BROKER_TEST_WRAP: '', // the seatbelt has its own tests (broker-sandbox.test.ts); most of these run the stand-in gate
    LAND_BROKER_LOG: p('broker.log'),
    LAND_BROKER_OFF: p('off'),
    LAND_BROKER_LIST: p('list.txt'),
    LAND_BROKER_POST: `bash ${p('post.sh')}`,
    LAND_BROKER_PRE_CMD: 'true',
    LAND_BROKER_PREPARE: 'true',
    LAND_BROKER_PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    LAND_BROKER_KEEP_ENV: 'STUB_CTL',
    LAND_BROKER_ARTIFACTS: p('artifacts'),
    STUB_CTL: ctl,
    TALOS_CI_CACHE: p('cache'),
    TALOS_HEAVY_GUARD: '/nonexistent',
    ...extraEnv,
  })
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, env, encoding: 'utf8' })
  const ok = (cwd: string, ...a: string[]) => {
    const r = git(cwd, ...a)
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const put = (dir: string, file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  // the repository: a base commit with the stand-in gate and the real push scripts, a bare origin, the broker's checkout
  if (!seed) {
    seed = p('seed')
    mkdirSync(seed)
    ok(seed, 'init', '-q', '-b', 'main')
    for (const f of [
      'gate-push.sh',
      'talos-machine.sh',
      'path-fold.sh',
      'gate-inputs.txt',
      'pre-push.sh',
      'check-no-personal.sh',
      'denylist.generic.txt',
      'verified-trailer.sh',
      'fleet-names.sh',
      'fleet-stop.sh',
      'fleet-state-push.sh',
      'check-ref-personal.sh',
      'stamp-personal-ok.sh',
      'heavy-lock.sh',
    ])
      put(seed, `scripts/${f}`, readFileSync(join(here, f), 'utf8'))
    cpSync(join(here, 'gate'), join(seed, 'scripts/gate'), { recursive: true })
    cpSync(join(here, 'ci-local'), join(seed, 'scripts/ci-local'), { recursive: true })
    put(seed, 'scripts/gate.sh', STUB_GATE)
    cpSync(join(here, '..', '.githooks'), join(seed, '.githooks'), { recursive: true })
    put(seed, 'apps/web/src/a.ts', 'x\n')
    put(seed, 'docs/a.md', 'a\n')
    put(seed, '.gitignore', 'node_modules\nscripts/personal-denylist.txt\n')
    ok(seed, 'add', '-A')
    ok(seed, 'commit', '-qm', 'base')
  }
  ok(T, 'clone', '-q', '--bare', '--no-hardlinks', seed, p('origin.git'))
  const origin = p('origin.git')
  ok(T, 'clone', '-q', origin, p('repo'))
  ok(T, 'clone', '-q', origin, p('mach')) // the machine that pushes finished branches
  ok(T, 'clone', '-q', origin, p('other')) // somebody else pushing to main
  const mach = p('mach')
  ok(mach, 'config', 'core.hooksPath', join(mach, '.githooks'))
  const other = p('other')

  const commitAt = (cwd: string, msg: string, when: number) =>
    spawnSync('git', ['commit', '-q', '-m', msg], {
      cwd,
      env: { ...env, GIT_AUTHOR_DATE: `${when} +0000`, GIT_COMMITTER_DATE: `${when} +0000` },
      encoding: 'utf8',
    })
  /** The approval file Pantheon writes on this Mac: "<tip> <base>", the folder 0700, the file 0600. Base defaults to main as it is now. */
  const approve = (machine: string, name: string, tip: string) => {
    const dir = p('approve')
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o700)
    const file = join(dir, `${machine}__${name}`)
    rmSync(file, { force: true })
    writeFileSync(file, `${tip} ${ok(origin, 'rev-parse', 'main')}\n`, { mode: 0o600 })
    chmodSync(file, 0o600)
    return file
  }
  /** A finished branch pushed to refs/heads/ready/<machine>/<name>; returns its tip. Each starts from origin's main as it is now. */
  const ready = (name: string, files: Record<string, string>, o: { approve?: boolean } = {}) => {
    ok(mach, 'fetch', '-q', 'origin')
    ok(mach, 'checkout', '-q', '-B', `w-${name.replace(/[^A-Za-z0-9]/g, '_')}`, 'origin/main')
    for (const [f, t] of Object.entries(files)) put(mach, f, t)
    ok(mach, 'add', '-A')
    const c = commitAt(mach, `change ${name}\n\nVerified: none - fixture`, T0)
    if (c.status !== 0) throw new Error(c.stderr)
    ok(mach, 'push', '-q', '-f', '--no-verify', 'origin', `HEAD:refs/heads/ready/cyclops/${name}`) // a ready branch is gated by the broker, not by the hook
    const tip = ok(mach, 'rev-parse', 'HEAD')
    if (o.approve !== false) approve('cyclops', name, tip)
    stamp(tip)
    return tip
  }
  /** What scripts/gate.sh --checks-only writes and a machine pushes beside its ready ref: refs/checks-ok/<tip>, made by the real helper in the machine's clone. */
  const stamp = (tip: string) => {
    const sh = (...a: string[]) => {
      const r = spawnSync('bash', [join(mach, 'scripts/gate/checks-stamp.sh'), ...a], {
        cwd: mach,
        env,
        encoding: 'utf8',
      })
      if (r.status !== 0) throw new Error(`checks-stamp ${a.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    sh('write', tip, sh('version', tip))
    ok(mach, 'push', '-q', '-f', 'origin', `refs/checks-ok/${tip}:refs/checks-ok/${tip}`)
  }
  const otherPushesToMain = (file: string) =>
    `cd '${other}' && git pull -q && mkdir -p '${dirname(file)}' && echo moved > '${file}' && git add -A && git commit -qm 'other work' && git push -q origin HEAD:main`

  /** One pass of the broker, `run --once`. */
  const run = async (e: Record<string, string> = {}) => {
    const r = await spawnAsync('bash', [BROKER, 'run', '--once'], { cwd: T, env: { ...env, ...e } })
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const mainSha = () => ok(origin, 'rev-parse', 'main')
  const results = () =>
    existsSync(p('state/results.tsv'))
      ? readFileSync(p('state/results.tsv'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [ts, id, tip, verdict, text] = l.split('\t')
            return { ts, id, tip, verdict, text }
          })
      : []
  const gateRuns = () =>
    existsSync(join(ctl, 'gate.log'))
      ? readFileSync(join(ctl, 'gate.log'), 'utf8')
          .split('\n')
          .filter((l) => l && !l.includes('--checks-only'))
      : []
  const fleetLine = () => ok(origin, 'show', 'refs/fleet/delphi:headline')
  const brokerLog = () => (existsSync(p('broker.log')) ? readFileSync(p('broker.log'), 'utf8') : '')
  const lines = (...paths: string[]) => paths.map((x) => (existsSync(x) ? readFileSync(x, 'utf8') : '')).join('\n')
  return {
    p,
    ctl,
    origin,
    other,
    ok,
    ready,
    approve,
    otherPushesToMain,
    run,
    mainSha,
    results,
    gateRuns,
    fleetLine,
    brokerLog,
    lines,
  }
}
