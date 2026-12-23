// `talos-app facts` (docs/bridge.md "talos-app facts"): one read-only command that says what is true right now. Every field is
// known (value, source, as_of) or unknown (a reason); nothing is guessed; nothing is written; no secret, no card text, no
// keyed address ever comes out; the time is bounded even when every source hangs.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretStore } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { loadEnv, paths } from '../src/config.ts'
import { parseConfig } from '../src/config-file.ts'
import { cmdFacts, collectFacts, type FactsDeps, type GhRun } from '../src/facts.ts'
import { readHistory } from '../src/facts-parts.ts'
import { openHistory } from '../src/history-store.ts'
import { PeerLedger } from '../src/peer/ledger.ts'
import { PEER_SECRET_SERVICE, peerSecretAccount } from '../src/peer/records.ts'
import { tempHome } from './helpers.ts'
import { memorySecrets } from './peer/helpers.ts'

const AT = '@' // an address with an at-sign in a source line reads as an email address to the personal check
const NOW = '2026-11-20T12:00:00.000Z'
const NOW_MS = Date.parse(NOW)
const HOUR = 3_600_000
const SECRET = 'whsec_SEEDEDSECRETVALUE0123456789abcdef'
const CARD_TEXT = 'CARD-TEXT-PRIVATE-do-not-print'
const KEYED = 'https://relay.example.com/k_KEYEDPATH0123456789'
const rel = (v: string) => ({ tag_name: `mac-v${v}`, draft: false, prerelease: false })
const FEED = [rel('0.1.8'), rel('0.1.9'), rel('0.1.10')]
const REPO_ROOT = join(import.meta.dir, '..', '..', '..')

// ---- a world ------------------------------------------------------------------------------------------------------

type World = ReturnType<typeof world>
function world(o: { platform?: NodeJS.Platform; relayUrl?: string | null } = {}) {
  const root = realpathSync(tempHome('talos-facts-')) // macOS's /tmp is /private/tmp: the one real path
  const home = join(root, 'home')
  const user = join(root, 'user')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(user, { recursive: true })
  const clock = fakeClock(NOW)
  const secrets = memorySecrets()
  const calls = { health: 0, feed: 0, gh: [] as string[][], git: [] as string[][], plutil: 0 }
  const relayUrl = o.relayUrl === null ? undefined : (o.relayUrl ?? 'https://relay.example.com')
  const env = loadEnv({
    TALOS_APP_HOME: home,
    HOME: user,
    ...(relayUrl ? { TALOS_APP_RELAY_URL: relayUrl } : {}),
  })
  const deps: FactsDeps = {
    now: clock.now,
    clock,
    platform: o.platform ?? 'darwin',
    alive: () => true,
    bridge: { version: '0.1.9', commit: 'abc1234' },
    fetch: async () => {
      calls.health++
      return Response.json({ ok: true, version: 'abc1234', release: '0.1.9' })
    },
    releaseFetch: async () => {
      calls.feed++
      return Response.json(FEED)
    },
    secrets,
    scratch: realpathSync(tempHome('talos-facts-scratch-')), // where the history copy is made: outside the snapshotted root
    checkout: root,
    git: async (args) => {
      calls.git.push(args)
      return undefined // not a git work tree
    },
    gh: async (args) => {
      calls.gh.push(args)
      return { code: 1, out: '' }
    },
    // a Mac by default: never the host's ps, Spotlight or plutil (a test that needs an app sets its own, see installApp)
    ps: async () => '',
    mdfind: async () => '',
    plutil: async () => undefined,
  }
  const w = (name: string, v: unknown) =>
    writeFileSync(join(home, name), typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 })
  return { root, home, user, clock, env, deps, secrets, calls, w }
}

const status = (over: Record<string, unknown> = {}) => ({
  v: 1,
  pid: 4242,
  instance: 'i1',
  started_at: '2026-11-20T09:00:00.000Z',
  mode: 'live',
  relay: { connected: true, last_connect_at: '2026-11-20T09:00:05.000Z', last_close_code: null },
  queue_depth: 0,
  unseen_oldest_at: null,
  permission_relay: false,
  permission_relay_declared: false,
  bridge_commit: 'abc1234',
  claude_session_marker_inherited: false,
  governor: null,
  last_owner_at: null,
  main_resend: false,
  last_stop_at: null,
  talos_channel: 'on',
  updated_at: NOW,
  ...over,
})

function writeConfig(home: string, patch: Record<string, unknown> = {}) {
  const example = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', 'config.default.json'), 'utf8')) as Record<
    string,
    unknown
  >
  const ok = parseConfig({ ...example, ...patch })
  if (!ok.ok) throw new Error(ok.message)
  writeFileSync(join(home, 'config.json'), JSON.stringify(ok.config), { mode: 0o600 })
}
const peer = (name: string) => ({ name, url: `https://${name}.example.com/hook/peer/cn_x`, daily_cap: 50 })

type SeedCard = { kind?: string; state?: string; created_at: string; title?: string; expires_at?: string }
type SeedSend = { peer: string; state: string; created_at: number }
/** history.sqlite as the bridge leaves it: made by the real opener, then closed (no -wal or -shm left). */
function seedHistory(home: string, o: { cards?: SeedCard[]; sends?: SeedSend[] }) {
  const store = openHistory(paths(home).historyDb)
  new PeerLedger(store.db)
  let n = 0
  for (const c of o.cards ?? [])
    store.db
      .query(
        "INSERT INTO cards (id, thread_id, binding_json, payload_hash, state, origin, risk, created_at, expires_at, actor) VALUES (?, 'general', ?, 'h', ?, 'agent', 'low', ?, ?, 'agent')",
      )
      .run(
        `card_${n++}`,
        JSON.stringify({ kind: c.kind ?? 'email', title: c.title ?? CARD_TEXT }),
        c.state ?? 'pending',
        c.created_at,
        c.expires_at ?? '2099-01-01T00:00:00.000Z',
      )
  for (const s of o.sends ?? [])
    store.db
      .query(
        'INSERT INTO peer_outbox (id, peer, body, label, created_at, next_at, attempts, state, detail) VALUES (?, ?, ?, NULL, ?, ?, 1, ?, ?)',
      )
      .run(`out_${n++}`, s.peer, CARD_TEXT, s.created_at, s.created_at, s.state, CARD_TEXT)
  store.close()
}

const PLIST = (extra = '') => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>app.talos.desktop</string>
  <key>CFBundleShortVersionString</key><string>0.1.7</string>
  <key>CFBundleVersion</key><string>0.1.7.12</string>
  <key>TalosCheckout</key><string>/home/alex/checkout-path-never-printed</string>
${extra}</dict>
</plist>
`
/** Puts a Talos.app under <root>/<where>/ and makes the running process (ps) name it; returns the app folder. */
function installApp(w: World, plist: string | Buffer, where = 'Applications'): string {
  const app = join(w.root, where, 'Talos.app')
  mkdirSync(join(app, 'Contents'), { recursive: true })
  writeFileSync(join(app, 'Contents', 'Info.plist'), plist)
  w.deps.ps = async () => `/usr/sbin/cron\n${app}/Contents/MacOS/Talos\n`
  return app
}

// ---- reading the result -------------------------------------------------------------------------------------------

type Known = {
  value: any
  source: string
  as_of: string
  stale?: boolean
  why?: string
  note?: string
  found_by?: string
}
type Unknown = { state: 'unknown'; reason: string }
const isField = (x: unknown): x is Known | Unknown =>
  typeof x === 'object' && x !== null && ('value' in x || (x as Unknown).state === 'unknown')
const F = (x: unknown) => x as any
const known = (x: unknown): Known => {
  expect(isField(x) && (x as Unknown).state !== 'unknown', JSON.stringify(x)).toBe(true)
  return x as Known
}
const unknown = (x: unknown): Unknown => {
  expect(F(x)?.state, JSON.stringify(x)).toBe('unknown')
  expect(typeof F(x).reason).toBe('string')
  expect(F(x).reason.length).toBeGreaterThan(3)
  return x as Unknown
}

/** Every leaf field in the tree, with its path. */
function leaves(x: unknown, path = ''): Array<[string, Known | Unknown]> {
  if (isField(x)) {
    const out: Array<[string, Known | Unknown]> = [[path, x]]
    // a field's value may hold more fields (one per link)
    if ('value' in x && typeof x.value === 'object' && x.value !== null)
      for (const [k, v] of Object.entries(x.value)) out.push(...leaves(v, `${path}.value.${k}`))
    return out
  }
  if (Array.isArray(x)) return x.flatMap((v, i) => leaves(v, `${path}[${i}]`))
  if (typeof x === 'object' && x !== null)
    return Object.entries(x).flatMap(([k, v]) =>
      k === 'v' || k === 'as_of' ? [] : leaves(v, path ? `${path}.${k}` : k),
    )
  return []
}

const run = (w: World, over: Partial<FactsDeps> = {}) => collectFacts(w.env, { ...w.deps, ...over }) as Promise<any>

afterEach(() => {})

// ---- the shape ----------------------------------------------------------------------------------------------------

describe('the shape', () => {
  test('one object {v:1, as_of, fields}; every field is known with source and as_of, or unknown with a reason', async () => {
    const w = world()
    w.w('status.json', status())
    writeConfig(w.home, { peers: [peer('work')] })
    const f = await run(w)
    expect(f.v).toBe(1)
    expect(f.as_of).toBe(NOW)
    for (const k of ['bridge', 'latest_release', 'app_behind', 'relay', 'updates', 'cards', 'peers', 'lock', 'main'])
      expect(f, k).toHaveProperty(k)
    const all = leaves(f)
    expect(all.length).toBeGreaterThan(15)
    for (const [path, x] of all) {
      if ((x as Unknown).state === 'unknown') {
        expect(typeof (x as Unknown).reason, path).toBe('string')
        expect(Object.keys(x).sort(), path).toEqual(['reason', 'state'])
      } else {
        const k = x as Known
        expect(typeof k.source, path).toBe('string')
        expect(k.source.length, path).toBeGreaterThan(2)
        expect(Date.parse(k.as_of), `${path} as_of`).not.toBeNaN()
        expect(k.value, path).not.toBeUndefined()
      }
    }
  })
})

// ---- bridge -------------------------------------------------------------------------------------------------------

describe('bridge', () => {
  test('the code on disk moved after the bridge started: needs_restart, and the running commit is named', async () => {
    const w = world()
    w.w('status.json', status({ bridge_commit: '1111111' }))
    const b = known((await run(w)).bridge)
    expect(b.value).toMatchObject({ commit: '1111111', needs_restart: true, liveness: 'live' })
  })
})

// ---- app (Mac) and the supervisor (elsewhere) ---------------------------------------------------------------------

// ---- the release feed ---------------------------------------------------------------------------------------------

// ---- relay --------------------------------------------------------------------------------------------------------

describe('relay', () => {
  test('behind: how many releases, and the last attempt (state, release, who, when)', async () => {
    const w = world()
    w.w('relay-connect.json', {
      v: 1,
      via: 'app',
      project_id: 'proj-0001',
      environment_id: 'env-0001',
      service_id: 'svc-0001',
      auto_update: false,
    })
    w.w('relay-auto.json', {
      v: 1,
      checked_at: NOW_MS - 5000,
      attempt: { release: '0.1.10', at: NOW_MS - 60_000, state: 'failed', by: 'auto', via: 'app', reason: 'a reason' },
    })
    const r = (await run(w, { fetch: async () => Response.json({ ok: true, version: 'abc1234', release: '0.1.8' }) }))
      .relay
    expect(known(r.release).value).toEqual({ state: 'behind', version: '0.1.8', latest: '0.1.10' })
    expect(known(r.behind).value).toBe(2)
    expect(known(r.via).value).toBe('app')
    expect(known(r.auto).value).toBe(false)
    expect(known(r.last_attempt).value).toEqual({
      state: 'failed',
      release: '0.1.10',
      by: 'auto',
      at: new Date(NOW_MS - 60_000).toISOString(),
    })
  })
})

// ---- updates ------------------------------------------------------------------------------------------------------

describe('updates', () => {
  const desktop = (w: World, body: unknown) => {
    mkdirSync(join(w.user, 'Library', 'Application Support', 'Talos'), { recursive: true })
    writeFileSync(
      join(w.user, 'Library', 'Application Support', 'Talos', 'desktop.json'),
      typeof body === 'string' ? body : JSON.stringify(body),
    )
  }

  test('on a Mac: the switch is desktop.json auto_update', async () => {
    const w = world({ platform: 'darwin' })
    desktop(w, { v: 1, auto_update: true, update_feed_url: 'https://feed.example.com/k_FEEDKEY' })
    const u = (await run(w)).updates
    expect(known(u.app_auto_update).value).toBe(true)
    expect(known(u.app_auto_update).source).toBe('desktop.json')
    desktop(w, { v: 1, auto_update: false })
    expect(known((await run(w)).updates.app_auto_update).value).toBe(false)
  })
})

// ---- cards --------------------------------------------------------------------------------------------------------

// ---- peers --------------------------------------------------------------------------------------------------------

// ---- lock ---------------------------------------------------------------------------------------------------------

// ---- main (a source checkout only) --------------------------------------------------------------------------------

const CONTEXTS = ['check', 'mod', 'image', 'desktop', 'mobile']
const ago = (ms: number) => new Date(NOW_MS - ms).toISOString()
type St = { context: string; state: string; description?: string }
const allFive = (state = 'success'): St[] =>
  CONTEXTS.map((c) => ({ context: `local-ci/${c}`, state, description: `passed on ci-runner in 400s` }))

/** A stub `gh`: signed in unless told not; the commit list and each commit's statuses (newest first, as GitHub lists them). */
function stubGh(o: {
  commits: Array<{ sha: string; age: number; statuses: St[] }>
  signedIn?: boolean
  missing?: boolean
  noList?: boolean
}) {
  const calls: string[][] = []
  const gh: GhRun = async (args) => {
    calls.push(args)
    if (o.missing) return { code: null, out: '', missing: true }
    if (args[0] === 'auth')
      return {
        code: o.signedIn === false ? 1 : 0,
        out: 'Logged in to github.com account PRIVATE-NAME (keyring)\nToken: gho_SECRETTOKEN',
      }
    const url = args.find((a) => a.startsWith('repos/')) ?? ''
    if (/\/commits\?/.test(url)) {
      if (o.noList) return { code: 1, out: 'HTTP 404' }
      return {
        code: 0,
        out: JSON.stringify(
          o.commits.map((c) => ({
            sha: c.sha,
            commit: {
              message: CARD_TEXT,
              committer: { date: ago(c.age), name: 'Private Name' },
              author: { email: 'alex@example.com' },
            },
          })),
        ),
      }
    }
    const m = /\/commits\/([0-9a-f]+)\/statuses/.exec(url)
    const c = o.commits.find((x) => x.sha === m?.[1])
    return c
      ? {
          code: 0,
          out: JSON.stringify(
            c.statuses.map((s) => ({
              ...s,
              creator: { login: 'someone' },
              target_url: 'https://ci.example.com/x?token=T',
            })),
          ),
        }
      : { code: 1, out: 'HTTP 404' }
  }
  return { gh, calls }
}
const sha = (n: number) => `${String(n).repeat(7)}${'0'.repeat(33)}`.slice(0, 40)

function checkoutWorld(gh: GhRun, remote = `https://x-access-token:ghp_SECRETTOKEN${AT}github.com/acme/widgets.git`) {
  const w = world()
  const git: FactsDeps['git'] = async (args) => {
    w.calls.git.push(args)
    if (args[0] === 'rev-parse') return w.root
    if (args[0] === 'remote') return remote
    return undefined
  }
  mkdirSync(join(w.root, 'apps', 'bridge', 'src'), { recursive: true })
  writeFileSync(join(w.root, 'apps', 'bridge', 'src', 'version.ts'), '')
  mkdirSync(join(w.root, 'docs'), { recursive: true })
  writeFileSync(join(w.root, 'docs', 'CI-MACHINES.md'), '')
  return { w, deps: { git, gh } satisfies Partial<FactsDeps> }
}

describe('main', () => {
  test('all five succeeded: the newest finished commit is green, with its age', async () => {
    const { gh, calls } = stubGh({
      commits: [
        { sha: sha(1), age: 2 * HOUR, statuses: allFive() },
        { sha: sha(2), age: 5 * HOUR, statuses: allFive() },
      ],
    })
    const { w, deps } = checkoutWorld(gh)
    const m = known((await run(w, deps)).main)
    expect(m.source).toBe('gh api commit statuses')
    expect(m.value).toEqual({
      newest_finished: { sha: '1111111', age_s: 7200, verdict: 'green', failed: [] },
      newer: [],
      last_green: { sha: '1111111', age_s: 7200 },
      looked_at: 2,
    })
    // read-only: only GETs of commit lists and statuses
    for (const a of calls) {
      expect(a[0] === 'auth' || a[0] === 'api').toBe(true)
      expect(a).not.toContain('--method')
      expect(a).not.toContain('-X')
      expect(a).not.toContain('POST')
    }
  })

  test('what gh prints (a name, a token, a commit message, an email, a link with a token) is never in the output', async () => {
    const { gh } = stubGh({ commits: [{ sha: sha(1), age: HOUR, statuses: allFive() }] })
    const { w, deps } = checkoutWorld(gh)
    const s = JSON.stringify(await run(w, deps))
    for (const bad of [
      'PRIVATE-NAME',
      'SECRETTOKEN',
      CARD_TEXT,
      'Private Name',
      'alex@example.com',
      'token=T',
      'someone',
      'acme',
      'widgets',
    ])
      expect(s, bad).not.toContain(bad)
  })
})

// ---- read-only ----------------------------------------------------------------------------------------------------

/** Every file and folder under `dir`: path, kind, size and mtime. A new file, a deleted one, a rewrite: all show. */
function snapshot(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const n of readdirSync(join(dir, rel)).sort()) {
    const p = join(rel, n)
    const st = require('node:fs').lstatSync(join(dir, p))
    out.push(`${p}|${st.isDirectory() ? 'd' : st.size}|${st.mtimeMs}`)
    if (st.isDirectory()) out.push(...snapshot(dir, p))
  }
  return out
}

describe('read-only', () => {
  function fullHome(platform: NodeJS.Platform) {
    const w = world({ platform })
    w.w('status.json', status())
    writeConfig(w.home, { peers: [peer('work'), peer('home')], settings_lock: true })
    w.w('peers-inbound.json', { v: 1, peers: [{ name: 'work', conn_id: 'cn_work' }] })
    w.w('peer-copied.json', { v: 1, copied: [{ name: 'home', copied_at: 1 }] })
    w.w('relay-connect.json', {
      v: 1,
      via: 'token',
      kind: 'project',
      project_id: 'proj-0001',
      environment_id: 'env-0001',
      service_id: 'svc-0001',
      auto_update: true,
    })
    w.w('relay-auto.json', { v: 1, checked_at: NOW_MS - 1000 })
    w.w('release-feed.json', { fetched_at: NOW_MS - 9 * HOUR, versions: ['0.1.8', '0.1.9'] }) // stale: a fetch is tried
    w.w('supervisor-status.json', { supervisor: { pid: 1, updated: NOW } })
    w.secrets.data.set(`${PEER_SECRET_SERVICE}\u0000${peerSecretAccount('work')}`, SECRET)
    seedHistory(w.home, {
      cards: [{ created_at: ago(HOUR) }],
      sends: [{ peer: 'work', state: 'sent', created_at: NOW_MS - HOUR }],
    })
    mkdirSync(join(w.user, 'Library', 'Application Support', 'Talos'), { recursive: true })
    writeFileSync(
      join(w.user, 'Library', 'Application Support', 'Talos', 'desktop.json'),
      JSON.stringify({ v: 1, auto_update: true }),
    )
    installApp(w, PLIST())
    return w
  }

  for (const platform of ['darwin', 'linux'] as const)
    test(`${platform}: no file under the home, the user folder or the app folder changes (path, size, mtime: all the same)`, async () => {
      const w = fullHome(platform)
      const before = snapshot(w.root)
      const f = await run(w)
      expect(known(f.cards).value.pending).toBe(1)
      expect(snapshot(w.root)).toEqual(before)
      // asked twice, and as the command: still the same
      await cmdFacts(
        w.env,
        ['--json'],
        { out: () => {}, err: () => {}, prompt: async () => '', sleep: async () => {}, now: w.clock.now },
        w.deps,
      )
      expect(snapshot(w.root)).toEqual(before)
    })

  test('the key store is only asked whether an item is there: facts never calls set or delete', async () => {
    const w = fullHome('darwin')
    let wrote = 0
    const store: SecretStore = {
      backend: 'secret_service',
      strength: 'os_keyring',
      get: async () => {
        wrote++ // a read of a value is as forbidden as a write
        return SECRET
      },
      set: async () => void wrote++,
      delete: async () => void wrote++,
      has: async () => true,
    }
    await run(w, { secrets: store })
    expect(wrote).toBe(0)
  })
})

// ---- no secret, no text -------------------------------------------------------------------------------------------

describe('nothing private comes out', () => {
  test("a seeded secret, a card's text, a message body and a keyed relay address are in neither form", async () => {
    const w = world({ relayUrl: KEYED })
    w.w('status.json', status())
    writeConfig(w.home, { peers: [peer('work')] })
    w.w('peers-inbound.json', { v: 1, peers: [{ name: 'work', conn_id: 'cn_SECRETCONNID' }] })
    w.secrets.data.set(`${PEER_SECRET_SERVICE}\u0000${peerSecretAccount('work')}`, SECRET)
    w.w('relay-connect.json', {
      v: 1,
      via: 'token',
      kind: 'project',
      project_id: 'PROJECTID123',
      environment_id: 'env-0001',
      service_id: 'svc-0001',
      domain: 'relay.example.com',
      auto_update: true,
    })
    seedHistory(w.home, {
      cards: [{ created_at: ago(HOUR), title: CARD_TEXT }],
      sends: [{ peer: 'work', state: 'refused', created_at: NOW_MS - 1000 }],
    })
    const f = await run(w, {
      fetch: async () => Response.json({ ok: true, version: 'abc1234', release: '0.1.9', secret: SECRET }),
    })
    const out: string[] = []
    await cmdFacts(
      w.env,
      [],
      {
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        prompt: async () => '',
        sleep: async () => {},
        now: w.clock.now,
      },
      w.deps,
    )
    const json: string[] = []
    await cmdFacts(
      w.env,
      ['--json'],
      {
        out: (l) => json.push(l),
        err: (l) => json.push(l),
        prompt: async () => '',
        sleep: async () => {},
        now: w.clock.now,
      },
      w.deps,
    )
    for (const text of [JSON.stringify(f), out.join('\n'), json.join('\n')])
      for (const bad of [
        SECRET,
        'SEEDEDSECRET',
        CARD_TEXT,
        'KEYEDPATH',
        'SECRETCONNID',
        'PROJECTID123',
        'conn_id',
        'cn_x',
      ])
        expect(text, bad).not.toContain(bad)
  })
})

// ---- time ---------------------------------------------------------------------------------------------------------

// ---- the command --------------------------------------------------------------------------------------------------

// ---- the review's fixes ---------------------------------------------------------------------------------------------

describe('Lock Talos settings, from an agent session', () => {
  const linked = (w: World) => {
    writeConfig(w.home, { peers: [peer('work'), peer('home')], settings_lock: true })
    w.w('peers-inbound.json', { v: 1, peers: [{ name: 'atlas', conn_id: 'cn_a' }] })
    w.secrets.data.set(`${PEER_SECRET_SERVICE}\u0000${peerSecretAccount('work')}`, SECRET)
  }

  test('an agent session with the lock on sees the link count and nothing about the links', async () => {
    const w = world()
    linked(w)
    const f = await run(w, { agent: true })
    expect(f.peers).toEqual({ state: 'locked', reason: 'Lock Talos settings is on', count: 3 })
    for (const bad of ['work', 'atlas', 'secret_present', 'needs_relink'])
      expect(JSON.stringify(f.peers), bad).not.toContain(bad)
    expect(known(f.lock).value).toBe(true)
  })

  test('the command decides "agent" from the terminal check: no terminal is an agent session, in both forms', async () => {
    const w = world()
    linked(w)
    const go = async (isTerminal: boolean | undefined, args: string[]) => {
      const out: string[] = []
      await cmdFacts(
        w.env,
        args,
        {
          ...(isTerminal === undefined ? {} : { isTerminal }),
          out: (l) => out.push(l),
          err: () => {},
          prompt: async () => '',
          sleep: async () => {},
          now: w.clock.now,
        },
        { ...w.deps },
      )
      return out.join('\n')
    }
    expect(await go(false, [])).toMatch(/^peers: locked \(Lock Talos settings is on\), 3 linked$/m)
    expect(JSON.parse(await go(false, ['--json'])).peers.state).toBe('locked')
    expect(await go(true, [])).toMatch(/^peer work: /m)
    expect(await go(undefined, [])).toMatch(/^peer work: /m)
  })
})

// ---- history.sqlite is read from a copy -------------------------------------------------------------------------------

describe('history.sqlite is read from a copy, made outside the home and always removed', () => {
  test('removed even when the open or a query throws (a file that is not a database)', async () => {
    const w = world()
    w.w('history.sqlite', 'this is not a sqlite file at all, padding padding padding padding')
    expect(unknown((await run(w)).cards).reason).toMatch(/cannot be read/)
    expect(readdirSync(w.deps.scratch as string)).toEqual([])
    // and for a copy that could not be made at all (a scratch folder that is not there)
    const r = readHistory(join(w.home, 'history.sqlite'), join(w.root, 'no-such-scratch'))
    expect(r.ok).toBe(false)
  })
})

// ---- a pipe, a link or the home itself where a file is expected --------------------------------------------------------
// (If one of these ever hangs, the whole test file hangs: a blocking read cannot be timed out. That is what they guard.)
