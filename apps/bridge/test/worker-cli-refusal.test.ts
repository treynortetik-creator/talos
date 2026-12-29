import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { defaultHome } from '../src/config.ts'
import { runTalos } from '../src/talos.ts'
import { fleetHomeOk, workerCliRefusal } from '../src/worker/cli-refusal.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
// a folder with no marker in it or above it (a fresh temp folder)
function plain() {
  const d = mkdtempSync(join(realpathSync(tmpdir()), 'wc-cwd-'))
  made.push(d)
  return d
}
async function run(argv: string[], env: Record<string, string>, cwd = plain(), entry = runCli) {
  const out: string[] = []
  const err: string[] = []
  const io = {
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => 'n',
    sleep: async () => {},
    now: Date.now,
  }
  const code = await entry(argv, io, { TALOS_APP_HOME: plain(), ...env }, { cwd })
  return { code, out: out.join('\n'), err: err.join('\n') }
}
describe('commands that read across threads or the Talos home, from a thread session', () => {
  test('the talos front door refuses report and codex run', async () => {
    for (const argv of [['report'], ['codex', 'run', '--thread', 'g', '--', 'x']]) {
      const r = await run(argv, { TALOS_SESSION_ROLE: 'worker' }, plain(), runTalos)
      expect(r.code).toBe(1)
      expect(r.err).toMatch(/not available in a thread session/)
    }
  })
  test('the early-dispatch commands are refused too: rollback and restore-last-good run before the rest of the CLI loads', async () => {
    for (const argv of [['rollback'], ['restore-last-good'], ['rollback', 'app']]) {
      const r = await run(argv, { TALOS_SESSION_ROLE: 'worker' })
      expect(r.code, argv.join(' ')).toBe(1)
      expect(r.err).toMatch(/not available in a thread session/)
    }
  })
})
test('leaving the worker environment unset does not open owner commands under a lead folder', () => {
  const root = plain()
  writeFileSync(join(root, '.talos-lead'), '{}')
  const child = join(root, 'child')
  mkdirSync(child)
  expect(workerCliRefusal(['post', 'general', 'hi'], {}, child)).toBeDefined()
})
describe('fleet setup from a thread session', () => {
  const fleetHome = () => {
    const d = join(plain(), 'fleet-home')
    mkdirSync(d)
    return d
  }
  const thread = (home?: string) => ({
    TALOS_APP_WORKER_THREAD: 'trip',
    TALOS_SESSION_ROLE: 'worker',
    ...(home === undefined ? {} : { TALOS_APP_HOME: home }),
  })
  test('against the default (live) home, a folder inside it, or a link to it, they stay refused', () => {
    const live = defaultHome()
    const link = join(plain(), 'fleet-link')
    symlinkSync(live, link)
    for (const home of [live, join(live, 'fleet-x'), link])
      expect(workerCliRefusal(['relay-local', 'install'], thread(home), plain())).toBeDefined()
  })
  test('on macOS and Windows a home spelled in another case is the live home or inside it; on Linux it is a different folder', () => {
    const live = defaultHome()
    const shouted = live.toUpperCase()
    expect(shouted).not.toBe(live)
    for (const platform of ['darwin', 'win32']) {
      expect(fleetHomeOk({ TALOS_APP_HOME: shouted }, platform), platform).toBe(false)
      expect(fleetHomeOk({ TALOS_APP_HOME: join(shouted, 'fleet-x') }, platform), platform).toBe(false)
    }
    expect(fleetHomeOk({ TALOS_APP_HOME: join(shouted, 'fleet-x') }, 'linux')).toBe(true)
    expect(fleetHomeOk({ TALOS_APP_HOME: join(live, 'fleet-x') }, 'linux')).toBe(false)
    expect(fleetHomeOk({ TALOS_APP_HOME: fleetHome() }, 'darwin')).toBe(true)
  })
  test('a home not named fleet-... stays refused, and a fleet-named link to an ordinary folder is judged by its target', () => {
    const other = join(plain(), 'talos-two')
    mkdirSync(other)
    const link = join(plain(), 'fleet-alias')
    symlinkSync(other, link)
    for (const home of [other, link])
      expect(workerCliRefusal(['relay-local', 'off'], thread(home), plain()), home).toMatch(/fleet home/)
    expect(fleetHomeOk({ TALOS_APP_HOME: fleetHome() })).toBe(true)
    expect(fleetHomeOk({ TALOS_APP_HOME: join(plain(), 'fleet-not-made-yet') })).toBe(true)
  })
  test("the supervisor itself and the owner's Stop and Start stay refused, even against a fleet home", () => {
    for (const argv of [['supervise'], ['supervise', 'start', '--anyway'], ['supervise', 'stop'], ['enroll']])
      expect(workerCliRefusal(argv, thread(fleetHome()), plain()), argv.join(' ')).toMatch(
        /not available in a thread session/,
      )
  })
})
describe('status, doctor and logs from a lead', () => {
  const LINES = [
    { level: 'info', time: 1, msg: 'trip line', thread: 'trip' },
    { level: 'info', time: 2, msg: 'garden line', thread: 'garden' },
    { level: 'info', time: 3, msg: 'no thread line' },
    { level: 'info', time: 4, msg: 'trip card', thread_id: 'trip' },
  ]
  function logs(env: Record<string, string>, cwd = plain()) {
    const home = plain()
    writeFileSync(join(home, 'bridge.log'), `${LINES.map((l) => JSON.stringify(l)).join('\n')}\nnot json\n`)
    return run(['logs'], { ...env, TALOS_APP_HOME: home }, cwd)
  }
  test("a thread session's logs show its own thread's lines and nothing else", async () => {
    const r = await logs({ TALOS_APP_WORKER_THREAD: 'trip', TALOS_SESSION_ROLE: 'worker' })
    expect(r.code).toBe(0)
    expect(r.out).toContain('trip line')
    expect(r.out).toContain('trip card')
    expect(r.out).not.toContain('garden line')
    expect(r.out).not.toContain('no thread line')
    expect(r.out).not.toContain('not json')
  })
  test("a thread session whose thread can't be told is shown nothing", async () => {
    const root = plain()
    writeFileSync(join(root, '.talos-lead'), '{}')
    const r = await logs({}, root)
    expect(r.code).toBe(1)
    expect(r.out).toBe('')
    expect(r.err).toMatch(/can't be told/)
    // the variable and the marker disagree: no thread
    writeFileSync(join(root, '.talos-lead'), JSON.stringify({ thread: 'garden' }))
    const d = await logs({ TALOS_APP_WORKER_THREAD: 'trip' }, root)
    expect(d.code).toBe(1)
    expect(d.out).toBe('')
  })
})

test('the developer fence allows a thread to read reports only when explicitly disabled, never close them', () => {
  const home = plain()
  const env = { TALOS_APP_WORKER_THREAD: 'trip', TALOS_APP_HOME: home }
  const allowed = (command: string) => workerCliRefusal(['errors', command], env, home) === undefined
  expect(allowed('list')).toBe(false)
  for (const value of ['false', false]) {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ dev: { thread_fence: value } }))
    expect(allowed('list')).toBe(value === false)
    expect(allowed('close')).toBe(false)
  }
})
