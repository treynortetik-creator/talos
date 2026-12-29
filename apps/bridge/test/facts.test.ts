import { expect, test } from 'bun:test'
import { mkdirSync, readdirSync, realpathSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, loadExampleConfig } from '@talos-app/testkit'
import { loadEnv, paths } from '../src/config.ts'
import { cmdFacts, collectFacts, type FactsDeps } from '../src/facts.ts'
import { HISTORY_COPY_MAX, readHistory } from '../src/facts-parts.ts'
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

type World = ReturnType<typeof world>
function world() {
  const root = realpathSync(tempHome('talos-facts-'))
  const home = join(root, 'home')
  mkdirSync(home, { mode: 0o700 })
  const clock = fakeClock(NOW)
  const secrets = memorySecrets()
  const env = loadEnv({ TALOS_APP_HOME: home, HOME: root, TALOS_APP_RELAY_URL: KEYED })
  const deps: FactsDeps = {
    now: clock.now,
    clock,
    platform: 'darwin',
    alive: () => true,
    bridge: { version: '0.1.9', commit: 'abc1234' },
    fetch: async () => Response.json({ ok: true, version: 'abc1234', secret: SECRET }),
    releaseFetch: async () => Response.json([]),
    secrets,
    scratch: realpathSync(tempHome()),
    checkout: root,
    git: async () => undefined,
    gh: async () => ({ code: 1, out: '' }),
    ps: async () => '',
    mdfind: async () => '',
    plutil: async () => undefined,
  }
  const w = (name: string, data: unknown) => writeFileSync(join(home, name), JSON.stringify(data), { mode: 0o600 })
  return { home, root, clock, secrets, env, deps, w }
}
async function output(w: World, args: string[], isTerminal = true) {
  const lines: string[] = []
  const print = (s: string) => lines.push(s)
  await cmdFacts(
    w.env,
    args,
    { isTerminal, out: print, err: print, prompt: async () => '', sleep: async () => {}, now: w.clock.now },
    w.deps,
  )
  return lines.join('\n')
}
const ago = (ms: number) => new Date(NOW_MS - ms).toISOString()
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

test('checkout diagnostics omit private GitHub data', async () => {
  const w = world()
  const remote = `https://x-access-token:ghp_SECRETTOKEN${AT}github.com/acme/widgets.git`
  w.deps.git = async ([cmd]) => (cmd === 'rev-parse' ? w.root : cmd === 'remote' ? remote : undefined)
  const sha = '1'.repeat(40)
  const commit = {
    message: CARD_TEXT,
    committer: { date: ago(HOUR), name: 'Private Name' },
    author: { email: 'alex@example.com' },
  }
  const statuses = ['check', 'mod', 'image', 'desktop', 'mobile'].map((name) => ({
    context: `local-ci/${name}`,
    state: 'success',
    creator: { login: 'someone' },
    target_url: 'https://ci.example.com/x?token=T',
  }))
  w.deps.gh = async (args) => ({
    code: 0,
    out:
      args[0] === 'auth'
        ? 'Logged in to github.com account PRIVATE-NAME (keyring)\nToken: gho_SECRETTOKEN'
        : JSON.stringify(args.some((a) => a.includes('/statuses')) ? statuses : [{ sha, commit }]),
  })
  mkdirSync(join(w.root, 'apps', 'bridge', 'src'), { recursive: true })
  writeFileSync(join(w.root, 'apps', 'bridge', 'src', 'version.ts'), '')
  mkdirSync(join(w.root, 'docs'), { recursive: true })
  writeFileSync(join(w.root, 'docs', 'CI-MACHINES.md'), '')

  const s = JSON.stringify(await collectFacts(w.env, w.deps))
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

test('diagnostics are read-only and omit private history, secrets and relay addresses', async () => {
  const w = world()
  w.w('config.json', { ...loadExampleConfig('default'), peers: [peer('work')] })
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

  const before = snapshot(w.root)
  const facts = await collectFacts(w.env, w.deps)
  expect(facts.cards).toMatchObject({ value: { pending: 1 } })
  for (const text of [JSON.stringify(facts), await output(w, []), await output(w, ['--json'])])
    for (const bad of [SECRET, CARD_TEXT, 'KEYEDPATH', 'SECRETCONNID', 'PROJECTID123', 'conn_id', 'cn_x'])
      expect(text).not.toContain(bad)
  expect(snapshot(w.root)).toEqual(before)
})

test('a history over 1 GB is not copied, and the refusal names that limit', () => {
  const file = join(tempHome(), 'history.sqlite')
  writeFileSync(file, '')
  truncateSync(file, HISTORY_COPY_MAX + 1)
  expect(readHistory(file)).toMatchObject({ ok: false, reason: expect.stringContaining('over 1 GB') })
})

test('a locked agent cannot see the linked peers a terminal can see', async () => {
  const w = world()
  w.w('config.json', { ...loadExampleConfig('default'), peers: [peer('work')], settings_lock: true })
  expect(JSON.parse(await output(w, ['--json'], false)).peers.state).toBe('locked')
  expect(await output(w, [], false)).not.toContain('peer work')
  expect(await output(w, [], true)).toContain('peer work')
})
