// gate-reads: apps/bridge/src/*
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { DEFAULT_ASK_RULES } from '../src/permission/ask-rules.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'
import { durableSqlite } from './sqlite-durable.ts'

// this file damages history.sqlite on purpose and reopens it: SQLite syncs as the product runs (sqlite-test-seam.ts)
durableSqlite()

const sh = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(['git', '-c', 'user.email=t@e.x', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (r.exitCode !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

/** A checkout on `main` with a first commit; `commit(name)` adds one more and returns its full sha. */
function world() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'talos-rb-')))
  sh(dir, 'init', '-q', '-b', 'main')
  mkdirSync(join(dir, 'apps', 'bridge', 'src'), { recursive: true })
  writeFileSync(join(dir, 'apps', 'bridge', 'package.json'), '{"name":"x","version":"0.0.0"}')
  writeFileSync(join(dir, 'apps', 'bridge', 'src', 'version.ts'), '// stand-in')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'one')
  const head = () => sh(dir, 'rev-parse', 'HEAD')
  const commit = (name: string) => {
    writeFileSync(join(dir, name), name)
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-q', '-m', name)
    return head()
  }
  return { dir, head, commit }
}

const goodFile = (home: string) => join(home, 'good-starts.json')
const entry = (repo: string, commit: string, at = '2026-01-01T00:00:00.000Z') => ({ commit, repo, recorded_at: at })
const writeRecord = (home: string, starts: unknown[]) =>
  writeFileSync(goodFile(home), JSON.stringify({ v: 1, starts }), { mode: 0o600 })

function harness(repoDir: string, home: string, pnpmCode = 0, answer = 'y') {
  const calls: string[][] = []
  const deps = {
    rollback: {
      repoDir,
      run: (cmd: string[], cwd: string) => {
        calls.push(cmd)
        // git and the settings check are real; pnpm is a recorder
        if (cmd[0] !== 'pnpm') {
          const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
          return { code: r.exitCode ?? 1, out: `${r.stdout}${r.stderr}`.trim() }
        }
        return { code: pnpmCode, out: pnpmCode ? 'ERR_PNPM_OUTDATED_LOCKFILE' : '' }
      },
    },
  }
  const io = {
    out: () => {},
    err: () => {},
    prompt: async () => answer,
    sleep: async () => {},
    now: () => Date.now(),
  }
  const runRaw = (...args: string[]) => runCli(['rollback', ...args], io, { TALOS_APP_HOME: home }, deps)
  // most tests are about what happens after the owner agreed
  const run = (...args: string[]) => runRaw('--yes', ...args)
  return { calls, run, runRaw }
}

describe('talos-app rollback', () => {
  test('goes to the newest healthy version that is not the current one, installs, and leaves the branch where it was', async () => {
    const w = world()
    const good1 = w.head()
    const good2 = w.commit('two')
    const foreign = w.commit('three') // started cleanly in another checkout only
    const broken = w.commit('four') // never started cleanly: not in the record
    const home = tempHome()
    writeRecord(home, [entry(join(w.dir, 'elsewhere'), foreign), entry(w.dir, good2), entry(w.dir, good1)])
    writeFileSync(join(home, 'history.sqlite'), 'owner history')
    writeFileSync(join(home, 'bridge.key'), 'test key')
    const preview = harness(w.dir, home)
    expect(await preview.run('--dry-run')).toBe(0)
    expect(w.head()).toBe(broken)
    expect(preview.calls.some((c) => c[0] === 'pnpm' || c.includes('checkout'))).toBe(false)
    const h = harness(w.dir, home)
    expect(await h.run()).toBe(0)
    expect(w.head()).toBe(good2)
    expect(sh(w.dir, 'rev-parse', 'main')).toBe(broken) // nothing was thrown away
    expect(h.calls.some((c) => c[0] === 'pnpm' && c.includes('install') && c.includes('--frozen-lockfile'))).toBe(true)
    expect(readFileSync(join(home, 'history.sqlite'), 'utf8')).toBe('owner history')
    expect(readFileSync(join(home, 'bridge.key'), 'utf8')).toBe('test key')
    // git and pnpm only: no kill, no push, no reset
    expect(h.calls.every((c) => c[0] === 'git' || c[0] === 'pnpm')).toBe(true)
    expect(h.calls.some((c) => c.includes('reset') || c.includes('push') || c.includes('clean'))).toBe(false)
  })

  test('refuses when tracked files are edited or staged, and discards nothing', async () => {
    const w = world()
    const good = w.head()
    w.commit('two')
    const home = tempHome()
    writeRecord(home, [entry(w.dir, good)])
    const file = join(w.dir, 'apps', 'bridge', 'package.json')
    writeFileSync(file, '{"my":"unsaved work"}')
    const head = w.head()
    const h = harness(w.dir, home)
    expect(await h.run()).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe('{"my":"unsaved work"}')
    expect(w.head()).toBe(head)
    expect(h.calls.some((c) => c.includes('checkout'))).toBe(false)
    expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(false)
    // staged only (a new file that was `git add`ed) counts as work too
    sh(w.dir, 'checkout', '-q', '--', '.')
    writeFileSync(join(w.dir, 'new.ts'), 'x')
    sh(w.dir, 'add', 'new.ts')
    const again = harness(w.dir, home)
    expect(await again.run()).toBe(1)
    expect(existsSync(join(w.dir, 'new.ts'))).toBe(true)
  })
})

describe('rollback gives honest reasons and never harms the checkout', () => {
  test('refuses, changing nothing, when the older version tracks a path where an ignored file sits', async () => {
    const w = world()
    const old = w.commit('settings.cfg') // the older version tracks settings.cfg
    sh(w.dir, 'rm', '-q', 'settings.cfg')
    writeFileSync(join(w.dir, '.gitignore'), 'settings.cfg\n')
    sh(w.dir, 'add', '.')
    sh(w.dir, 'commit', '-q', '-m', 'ignore it')
    writeFileSync(join(w.dir, 'settings.cfg'), 'mine, never committed')
    const head = w.head()
    const home = tempHome()
    writeRecord(home, [entry(w.dir, old)])
    const h = harness(w.dir, home)
    expect(await h.run()).toBe(1)
    expect(readFileSync(join(w.dir, 'settings.cfg'), 'utf8')).toBe('mine, never committed')
    expect(w.head()).toBe(head)
    expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(false)
  })

  // The older version tracks `tracked`; the newer one removed them and ignores `ignoredPaths`, where the owner has `mine`.
  const blocked = (name: string, setup: (dir: string) => void) => {
    test(`refuses, changing nothing, when ${name}`, async () => {
      const w = world()
      setup(w.dir)
      const old = w.head()
      sh(w.dir, 'rm', '-rq', '--', ...sh(w.dir, 'ls-files', '-z', '--', ':!apps').split('\0').filter(Boolean))
      writeFileSync(join(w.dir, '.gitignore'), 'data\ncafé.cfg\nlink2\n')
      sh(w.dir, 'add', '.')
      sh(w.dir, 'commit', '-q', '-m', 'drop and ignore')
      const head = w.head()
      writeFileSync(join(w.dir, 'café.cfg'), 'mine')
      writeFileSync(join(w.dir, 'data'), 'mine')
      symlinkSync('nowhere', join(w.dir, 'link2'))
      const home = tempHome()
      writeRecord(home, [entry(w.dir, old)])
      const h = harness(w.dir, home)
      expect(await h.run()).toBe(1)
      expect(readFileSync(join(w.dir, 'café.cfg'), 'utf8')).toBe('mine')
      expect(readFileSync(join(w.dir, 'data'), 'utf8')).toBe('mine')
      expect(readlinkSync(join(w.dir, 'link2'))).toBe('nowhere')
      expect(w.head()).toBe(head)
      expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(false)
    })
  }
  const track = (dir: string, rel: string, text = 'old') => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
    sh(dir, 'add', '-f', '--', rel)
    sh(dir, 'commit', '-q', '-m', rel)
  }
  blocked('an ignored FILE sits where the older version tracks a folder of that name', (d) => track(d, 'data/x.json'))
})

test('repeated rollbacks go back one version at a time, reach the oldest, and never return to what they left', async () => {
  const w = world()
  const c = w.head()
  const b = w.commit('b')
  const a = w.commit('a') // newest, and the one that is broken
  const home = tempHome()
  // the record is not in history order: a version that started again after an earlier rollback is at the front
  writeRecord(home, [entry(w.dir, c), entry(w.dir, a), entry(w.dir, b)])
  const first = harness(w.dir, home, 1) // the packages of the older version cannot be installed: said, never "rolled back"
  expect(await first.run()).toBe(1)
  expect(w.head()).toBe(b)
  expect(await harness(w.dir, home).run()).toBe(0)
  expect(w.head()).toBe(c)
  const last = harness(w.dir, home)
  expect(await last.run()).toBe(1)
  expect(w.head()).toBe(c)
})

test('a rebase leaves the checkout untouched', async () => {
  const w = world()
  const good = w.head()
  w.commit('two')
  const home = tempHome()
  writeRecord(home, [entry(w.dir, good)])
  mkdirSync(join(w.dir, '.git', 'rebase-merge'))
  const before = sh(w.dir, 'status', '--porcelain=v2', '--branch')
  const h = harness(w.dir, home)
  expect(await h.run()).toBe(1)
  expect(sh(w.dir, 'status', '--porcelain=v2', '--branch')).toBe(before)
  expect(h.calls.some((c) => c.includes('checkout') || c[0] === 'pnpm')).toBe(false)
})

describe('rollback asks first', () => {
  // Claude Code matches a rule against the command text: `*` is any run of characters (docs/CLAUDE-CODE.md C3.1).
  const asks = (cmd: string) =>
    DEFAULT_ASK_RULES.some((rule) => {
      const inner = /^Bash\((.*)\)$/.exec(rule)?.[1] ?? ''
      return new RegExp(
        `^${inner
          .split('*')
          .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
      ).test(cmd)
    })

  test('the ask rules list it, so an agent running it reaches the owner as a card, including a quoted path', () => {
    for (const cmd of [
      'talos-app rollback --yes',
      'bun run "/home/alex/my repo/apps/bridge/src/talos.ts" rollback --yes',
    ])
      expect(asks(cmd), cmd).toBe(true)
    expect(asks('talos-app status')).toBe(false)
    expect(asks('git log --grep rollback')).toBe(false)
  })

  test('without --yes it asks, and anything but yes (an empty answer is what a run with no terminal gets) changes nothing', async () => {
    const w = world()
    const good = w.head()
    const bad = w.commit('two')
    const home = tempHome()
    writeRecord(home, [entry(w.dir, good)])
    for (const answer of ['', 'n']) {
      const h = harness(w.dir, home, 0, answer)
      expect(await h.runRaw()).toBe(1)
      expect(h.calls.some((c) => c.includes('checkout') || c[0] === 'pnpm')).toBe(false)
    }
    expect(w.head()).toBe(bad)
    const yes = harness(w.dir, home, 0, 'y')
    expect(await yes.runRaw()).toBe(0)
    expect(w.head()).toBe(good)
  })
})

describe('rollback checks that the older code can use the settings', () => {
  /** Commits a stand-in for the settings loader: it keeps only `known` top-level keys and accepts only `versions`. */
  const loader = (w: ReturnType<typeof world>, known: string[], versions: number[]) => {
    writeFileSync(
      join(w.dir, 'apps', 'bridge', 'src', 'config-file.ts'),
      `// ${w.head()}
export function parseConfig(v: Record<string, unknown>) {
  if (!${JSON.stringify(versions)}.includes(v.version as number)) return { ok: false, message: 'config.json invalid at version' }
  const config: Record<string, unknown> = {}
  for (const k of ${JSON.stringify(known)}) if (k in v) config[k] = v[k]
  return { ok: true, config }
}
`,
    )
    sh(w.dir, 'add', '.')
    sh(w.dir, 'commit', '-q', '-m', 'loader')
    return w.head()
  }
  const settings = (home: string, v: Record<string, unknown>) =>
    writeFileSync(join(home, 'config.json'), JSON.stringify(v), { mode: 0o600 })

  test('refuses a target that would erase a setting on its first write, puts the checkout back, and installs nothing', async () => {
    const w = world()
    const old = loader(w, ['version', 'rev'], [1])
    const now = loader(w, ['version', 'rev', 'extra'], [1])
    const home = tempHome()
    writeRecord(home, [entry(w.dir, old)])
    settings(home, { version: 1, rev: 1, extra: { keep: true } })
    const before = readFileSync(join(home, 'config.json'), 'utf8')
    const h = harness(w.dir, home)
    expect(await h.run()).toBe(1)
    expect(w.head()).toBe(now)
    expect(sh(w.dir, 'symbolic-ref', '--short', 'HEAD')).toBe('main') // back on the branch it started on
    expect(sh(w.dir, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(false)
    expect(readFileSync(join(home, 'config.json'), 'utf8')).toBe(before)
  })
})

describe('the bridge notes a healthy start', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })

  test(
    'a start whose ready work throws is not recorded',
    async () => {
      let calls = 0
      h = await startHarness({ startBridge: false, bridge: { random: () => 0, onHealthyStart: () => void calls++ } })
      const bridge = h.bridge
      bridge.ctx.schedules = {
        onReady() {
          throw new Error('this version breaks right after ready')
        },
        stop() {},
        idle: async () => {},
        childrenEnded: async () => {},
      } as never
      bridge.start()
      // onReady stamps last_connect_at before it reaches the schedules; it is synchronous, so once the stamp is there it has run or thrown
      await waitFor(() => bridge.ctx.store.kvGet('last_connect_at') !== undefined, 3000, 'ready handled')
      expect(calls).toBe(0)
    },
    t(15_000),
  )
})
