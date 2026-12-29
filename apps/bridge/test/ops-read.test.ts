// m5/lead-errors-read: a thread's own session may run `errors list` and `errors show` (and nothing else under `errors`)
// only when the owner turned `session_opts.ops_read` on for THAT thread. The flag is the owner's alone: no app patch, agent
// proposal or tool turns it on. Every claim in the PR text is one of these tests.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { ConfigFile } from '../src/config-file.ts'
import { problemDirs } from '../src/problems/store.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), p))
  made.push(d)
  return d
}

const FP = '34'.repeat(16)
const SECRET_NOTE = 'owner typed this note about a private message'
/** A Talos home whose config names threads `t1` (ops_read as given) and `t2` (no flag), with one stored problem. */
function home(opts: { t1?: unknown; raw?: string } = {}) {
  const h = tmp('ops-home-')
  writeFileSync(
    join(h, 'config.json'),
    opts.raw ??
      JSON.stringify({
        threads: [
          { id: 't1', session_opts: opts.t1 === undefined ? {} : { ops_read: opts.t1 } },
          { id: 't2', session_opts: {} },
        ],
      }),
  )
  const d = problemDirs(h)
  mkdirSync(d.open, { recursive: true })
  writeFileSync(join(d.open, 'shot.png'), 'x')
  writeFileSync(
    join(d.open, `${FP}.json`),
    JSON.stringify({
      v: 1,
      trust: 'external',
      fingerprint: FP,
      source: 'web',
      kind: 'owner',
      name: 'TypeError',
      message: `failed reading ${h}/media/x`,
      frames: [{ fn: 'f', file: `${h}/a.ts`, line: 1 }],
      device: 'browser',
      routes: [],
      steps: SECRET_NOTE,
      screenshot_file: 'shot.png',
      versions_seen: [],
      count: 1,
      first_seen: 'x',
      last_seen: 'x',
      truncated: false,
      ids: [],
    }),
  )
  writeFileSync(join(d.open, `${'12'.repeat(16)}.json`), '{ not json')
  return h
}
const cwdPlain = () => tmp('ops-cwd-')
async function run(argv: string[], env: Record<string, string>, h: string, cwd = cwdPlain()) {
  const out: string[] = []
  const err: string[] = []
  const io = {
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => 'n',
    sleep: async () => {},
    now: () => Date.now(),
  }
  const code = await runCli(argv, io, { TALOS_APP_HOME: h, ...env }, { cwd })
  return { code, out: out.join('\n'), err: err.join('\n') }
}
const asT1 = { TALOS_APP_WORKER_THREAD: 't1', TALOS_SESSION_ROLE: 'worker' }
const REFUSED = /not available in/

describe('the fence without the flag', () => {
  test('another thread without the flag is refused while t1 has it', async () => {
    const h = home({ t1: true })
    const r = await run(['errors', 'list'], { TALOS_APP_WORKER_THREAD: 't2', TALOS_SESSION_ROLE: 'worker' }, h)
    expect(r.code).toBe(1)
    expect(r.err).toMatch(REFUSED)
    expect((await run(['errors', 'show', '3434'], { TALOS_APP_WORKER_THREAD: 'nope' }, h)).code).toBe(1)
  })
})

describe('the fence with the flag on', () => {
  test('errors show runs; it leaves out the screenshot path, the owner note and the Talos home path', async () => {
    const h = home({ t1: true })
    const r = await run(['errors', 'show', '3434'], asT1, h)
    expect(r.code).toBe(0)
    expect(r.out).toContain('TypeError')
    expect(r.out).not.toContain(h)
    expect(r.out).not.toContain('screenshot_path')
    expect(r.out).not.toContain(SECRET_NOTE)
    expect(r.out).toContain('$TALOS_APP_HOME')
  })
  for (const argv of [
    ['errors', 'close', '3434'],
    ['errors', 'clear'],
    ['errors', 'ack', '3434'],
    ['errors', 'purge'],
    ['errors'],
    ['errors', '--all', 'list'],
    ['report'],
    ['digest'],
    ['trust'],
  ])
    test(`talos-app ${argv.join(' ')} stays refused with the flag on`, async () => {
      const r = await run(argv, asT1, home({ t1: true }))
      if (argv.length === 1 && argv[0] === 'errors') return expect(r.err).toMatch(REFUSED)
      expect(r.code).toBe(1)
      expect(r.err).toMatch(REFUSED)
    })
})

describe('how the fence knows the thread: the .talos-lead marker', () => {
  const lead = (marker: string, depth = 0) => {
    const root = cwdPlain()
    writeFileSync(join(root, '.talos-lead'), marker)
    let cwd = root
    for (let i = 0; i < depth; i++) {
      cwd = join(cwd, `d${i}`)
      mkdirSync(cwd)
    }
    return cwd
  }
  test('the variables and the marker must name the same thread', async () => {
    const h = home({ t1: true })
    const a = await run(['errors', 'list'], { TALOS_APP_WORKER_THREAD: 't1' }, h, lead('{"thread":"t2"}'))
    expect(a.code).toBe(1)
    const b = await run(['errors', 'list'], { TALOS_APP_WORKER_THREAD: 't2' }, h, lead('{"thread":"t1"}'))
    expect(b.code).toBe(1)
    const c = await run(['errors', 'list'], { TALOS_APP_WORKER_THREAD: 't1' }, h, lead('{"thread":"t1"}'))
    expect(c.code).toBe(0)
  })
})

describe('no agent path can set ops_read', () => {
  const trip = {
    id: 'trip',
    name: 'Trip',
    kind: 'fixed',
    order: 5,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    session: 'dedicated',
  }
  function file(opsRead?: boolean) {
    const dir = tmp('ops-cfg-')
    const cfg = loadExampleConfig('default')
    const t = { ...trip, ...(opsRead === undefined ? {} : { session_opts: { ops_read: opsRead } }) }
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ ...cfg, threads: [...cfg.threads, t], dedicated: { enabled: true } }),
      {
        mode: 0o600,
      },
    )
    const f = new ConfigFile(join(dir, 'config.json'), { roots: { home: dir, talosHome: dir }, log: { warn() {} } })
    f.load()
    return f
  }
  const withOpts = (f: ConfigFile, session_opts: unknown) =>
    f.config.threads.map((t) => (t.id === 'trip' ? { ...t, session_opts } : t))
  const tripOpts = (f: ConfigFile) =>
    f.config.threads.find((t) => t.id === 'trip')?.session_opts as Record<string, unknown>

  test('a patch that turns it on is config_field_forbidden and writes nothing', () => {
    const f = file()
    const r = f.applyPatch(f.config.rev, { threads: withOpts(f, { ops_read: true }) })
    expect(r).toMatchObject({ ok: false, code: 'config_field_forbidden' })
    expect(tripOpts(f)?.ops_read).toBeUndefined()
  })
})
