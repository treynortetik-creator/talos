// `talos-app peer ...` and `talos-app devices list|revoke` for the agent (owner ruling 2026-11-19): the agent runs them itself unless
// "Lock Talos settings" is on. The real config.json, history.sqlite and devices.json in a temp home. Fixed fake ids only.
import { describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId } from '@talos-app/protocol'
import { loadExampleConfig } from '@talos-app/testkit'
import { agentCliRefusal } from '../src/agent-cli.ts'
import { outsideRefusal } from '../src/agent-quiet.ts'
import { loadEnv } from '../src/config.ts'
import { ConfigFile } from '../src/config-file.ts'
import { denyRules } from '../src/guards/rules.ts'
import { HistoryStore } from '../src/history-store.ts'
import { cliParityRefusal } from '../src/hub/cli-parity.ts'
import { terminalOnly } from '../src/talos.ts'
import { SETTINGS_LOCKED } from '../src/trust.ts'
import { HandoffLedger } from '../src/worker/handoff.ts'
import { tempHome } from './helpers.ts'
import { spokenAgo } from './spoken-ago.ts'

const D1 = 'd_aaaaaaaaaaaaaaaaaaaa'
const D2 = 'd_bbbbbbbbbbbbbbbbbbbb'
const D3 = 'd_cccccccccccccccccccc'
const JWK = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }
const MIN = 60_000

type World = ReturnType<typeof world>
function world(
  o: {
    lock?: boolean
    noConfig?: boolean
    devices?: Array<{ id: string; name: string; revoked?: boolean }>
    owner?: Array<{ thread: string; minutes: number; via?: string }>
    outside?: Record<string, number> // thread -> minutes from now
    taint?: boolean
    lastDevice?: { id: string; minutes: number }
    handoff?: { lead: string; minutes: number }
    dedicated?: string[] // threads with their own session
    disableDedicated?: boolean
    workers?: string // the supervisor's workers.json, as written
    badHandoffs?: boolean // a handoffs table the query cannot read
    history?: boolean
  } = {},
) {
  const home = tempHome('talos-agentcli-')
  const cfg = loadExampleConfig('default')
  if (o.workers !== undefined) writeFileSync(join(home, 'workers.json'), o.workers)
  if (!o.noConfig)
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        ...cfg,
        ...(o.lock ? { settings_lock: true } : {}),
        ...(o.dedicated
          ? {
              dedicated: { enabled: !o.disableDedicated },
              threads: [
                ...cfg.threads,
                ...o.dedicated.map((id) => ({
                  ...cfg.threads[0],
                  id,
                  name: `Thread ${id}`,
                  kind: 'agent',
                  session: 'dedicated',
                })),
              ],
            }
          : {}),
      }),
      {
        mode: 0o600,
      },
    )
  if (o.devices)
    writeFileSync(
      join(home, 'devices.json'),
      JSON.stringify({
        version: 1,
        devices: o.devices.map((d) => ({
          id: d.id,
          name: d.name,
          pubkey_jwk: JWK,
          ...(d.revoked ? { revoked_at: '2026-01-01T00:00:00.000Z' } : {}),
        })),
      }),
      { mode: 0o600 },
    )
  if (o.history !== false) {
    const store = new HistoryStore(join(home, 'history.sqlite'))
    for (const m of o.owner ?? [])
      store.addMessage({
        id: newId('m'),
        thread_id: m.thread,
        author: 'owner',
        kind: 'text',
        text: 'link my other Talos',
        format: 'plain',
        attachments: [],
        via: m.via ?? 'app',
        created_at: new Date(Date.now() + m.minutes * MIN).toISOString(),
      } as never)
    for (const [t, min] of Object.entries(o.outside ?? {}))
      store.kvSet(`outside_text_at:${t}`, String(Date.now() + min * MIN))
    if (o.taint)
      store.kvSet('peer_taint', JSON.stringify({ peers: ['work'], last_msg_id: 'pm_1', chain: 0, at: Date.now() }))
    if (o.lastDevice)
      store.kvSet(
        'last_owner_device',
        JSON.stringify({ device_id: o.lastDevice.id, at: Date.now() + o.lastDevice.minutes * MIN }),
      )
    if (o.badHandoffs) store.db.exec('CREATE TABLE handoffs (x)')
    if (o.handoff)
      new HandoffLedger(store.db).record({
        id: newId('m'),
        lead: o.handoff.lead,
        dir: 'to_main',
        type: 'TASK',
        text: 'a result',
        at: Date.now() + o.handoff.minutes * MIN,
      })
    store.close()
  }
  return { home, env: loadEnv({ TALOS_APP_HOME: home } as Record<string, string>) }
}
const plain = () => tempHome('ac-cwd-')
const MAIN = {}
const thread = (t: string) => ({ TALOS_APP_WORKER_THREAD: t, TALOS_SESSION_ROLE: 'worker' })
function gate(w: World, argv: string[], o: { terminal?: boolean; raw?: Record<string, string> } = {}) {
  return agentCliRefusal(w.env, argv, { terminal: o.terminal ?? false, raw: o.raw ?? MAIN, cwd: plain() })
}
const CODE = 'talos-link:relay.example.com/cn_abcdefghijklmnopqrstuv/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const ALL = [
  ['peer', 'accept', CODE, '--name', 'home'],
  ['devices', 'revoke', D3],
]

describe('the lock and the terminal', () => {
  test('the guards keep denying peer and devices: both stay terminal-only for them', () => {
    expect(terminalOnly(['peer', 'create', 'work'])).toBe('peer')
    expect(terminalOnly(['devices', 'revoke', D1])).toBe('devices')
    const rules = denyRules({ home: '/h', writeDenied: [] } as never)
    expect(rules).toContain('Bash(talos-app peer:*)')
    expect(rules).toContain('Bash(talos-app devices:*)')
  })

  test('lock on: the one sentence for every agent run; a terminal runs exactly as today, lock on or off', () => {
    const w = world({ lock: true })
    for (const a of ALL) {
      expect(gate(w, a), a.join(' ')).toBe(SETTINGS_LOCKED)
      expect(gate(w, a, { terminal: true }), a.join(' ')).toBeUndefined()
    }
  })
  test('a config that cannot be read: refused from an agent, the terminal goes on', () => {
    const w = world({ noConfig: true })
    for (const a of ALL) {
      expect(gate(w, a), a.join(' ')).toMatch(/config\.json/)
      expect(gate(w, a, { terminal: true }), a.join(' ')).toBeUndefined()
    }
  })
})

describe('(A) one rule for every agent session: nothing outside reached any thread since the owner last spoke', () => {
  const SENSITIVE = [...ALL, ['peer', 'create', 'work']]
  const devs = [
    { id: D1, name: 'A' },
    { id: D2, name: 'B' },
    { id: D3, name: 'C' },
  ]
  const refused = (w: World, raw: Record<string, string>) => SENSITIVE.map((a) => gate(w, a, { raw }))
  const runs = (w: World, raw: Record<string, string>) => {
    for (const a of SENSITIVE) expect(gate(w, a, { raw }), a.join(' ')).toBeUndefined()
  }
  const REFUSES = /outside text.*terminal/s
  test('outside text from another thread blocks peer changes until the owner speaks again', () => {
    const w = world({ owner: [{ thread: 'general', minutes: -10 }], outside: { inbox: -5 } })
    expect(gate(w, ['peer', 'create', 'work'])).toMatch(REFUSES)
    const cleared = world({ owner: [{ thread: 'general', minutes: -1 }], outside: { inbox: -5 } })
    expect(gate(cleared, ['peer', 'create', 'work'])).toBeUndefined()
  })
  test('a dedicated thread requires fresh owner input in that thread', () => {
    const dirty = { dedicated: ['trip'], outside: { trip: -30 }, devices: devs, lastDevice: { id: D1, minutes: -1 } }
    const w = world({ ...dirty, lastDevice: { id: D1, minutes: -20 }, owner: [{ thread: 'general', minutes: -20 }] })
    for (const r of refused(w, MAIN)) expect(r).toMatch(REFUSES)
    runs(world({ ...dirty, owner: [{ thread: 'trip', minutes: -1 }] }), thread('trip'))
  })
  describe('a session that outlives its thread being dedicated (the supervisor lets it finish its turn)', () => {
    const busy = JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: '2026-11-19T00:00:00.000Z', workers_supported: true },
      threads: {
        trip: {
          state: 'busy',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: 1,
          cwd: '/home/alex/trip',
          error: null,
        },
      },
    })
    const parked = busy.replace('"busy"', '"parked"')
    const tainted = (o: Parameters<typeof world>[0]) =>
      world({
        owner: [{ thread: 'general', minutes: -20 }],
        outside: { trip: -30 },
        devices: devs,
        lastDevice: { id: D1, minutes: -20 },
        ...o,
      })
    test('disabling dedicated sessions mid-turn keeps the block until the worker parks', () => {
      const opts = { dedicated: ['trip'], disableDedicated: true }
      for (const r of refused(tainted({ ...opts, workers: busy }), MAIN)) expect(r).toMatch(REFUSES)
      runs(tainted({ ...opts, workers: parked }), MAIN)
    })
    test('a workers.json that cannot be read fails closed (every thread counts); no file at all means no session', () => {
      for (const bad of ['{ not json', JSON.stringify({ v: 2, threads: {} }), '[]']) {
        const w = tainted({ workers: bad })
        for (const r of refused(w, MAIN)) expect(r).toMatch(REFUSES)
      }
      runs(tainted({}), MAIN)
    })
  })
  test('a hand-off query that errors refuses (fails closed); no handoffs table at all is no hand-off', () => {
    const w = world({ owner: [{ thread: 'general', minutes: -10 }], badHandoffs: true })
    expect(gate(w, ['peer', 'create', 'work'])).toMatch(/hand-off|history/)
    expect(gate(world({ owner: [{ thread: 'general', minutes: -10 }] }), ['peer', 'create', 'work'])).toBeUndefined()
  })
  test('with no typed message on record, the newest typed row is what counts', () => {
    const rows = [
      { thread: 'general', minutes: -10 },
      { thread: 'general', minutes: -1, via: 'voice' },
    ] // prettier-ignore
    const w = world({ owner: rows, outside: { general: -5 } })
    const store = new HistoryStore(join(w.home, 'history.sqlite'))
    for (const scope of [undefined, 'general']) expect(outsideRefusal(store, Date.now(), scope)).toMatch(REFUSES)
    store.close()
  })
  test('for two hours after speech only a link code may be asked for', () => {
    const more = 'peer add,peer rotate,relay update,relay auto,relay disconnect,sandbox off,share shortcut,share revoke'
    for (const minutes of [1, 121]) {
      const w = world({
        owner: [{ thread: 'general', minutes: -10 }],
        devices: devs,
        lastDevice: { id: D1, minutes: -10 },
      }) // prettier-ignore
      const store = new HistoryStore(join(w.home, 'history.sqlite'))
      spokenAgo({ store }, minutes)
      store.close()
      for (const a of [...SENSITIVE, ...more.split(',').map((m) => m.split(' '))])
        expect(/spoke aloud/.test(gate(w, a) ?? ''), a.join(' ')).toBe(minutes === 1)
      expect(gate(w, ['peer', 'link'])).toBeUndefined()
      expect(gate(world({ lock: true }), ['share', 'shortcut'])).toBeUndefined() // the lock is not about these
      if (minutes === 121) runs(w, MAIN)
    }
  })
  test('a phone clock 10 minutes fast: his words count from when the bridge received them, so outside text after them refuses', () => {
    // his message was received 5 minutes ago (the bridge's own clock, kv last_owner_device) but carries a phone time 5 minutes ahead;
    // the outside text arrived 2 minutes ago. By the row's time his words would look newer than the text.
    const w = world({
      owner: [{ thread: 'general', minutes: 5 }],
      lastDevice: { id: D1, minutes: -5 },
      outside: { general: -2 },
    })
    expect(gate(w, ['peer', 'create', 'work'])).toMatch(REFUSES)
  })
  test('history.sqlite missing or unreadable: sensitive commands are refused (fails closed); the others run', () => {
    const missing = world({ history: false })
    for (const a of SENSITIVE) expect(gate(missing, a), a.join(' ')).toMatch(/history/)
    expect(gate(missing, ['peer', 'list'])).toBeUndefined()
    const junk = world({ history: false })
    writeFileSync(join(junk.home, 'history.sqlite'), 'not a database')
    expect(gate(junk, ['peer', 'create', 'work'])).toMatch(/history/)
  })
})

describe('(B) device lock-out', () => {
  const two = [
    { id: D1, name: 'Phone' },
    { id: D2, name: 'Laptop browser' },
  ]
  test('the last approved device is refused', () => {
    const w = world({
      devices: [
        { id: D1, name: 'Phone' },
        { id: D2, name: 'Old', revoked: true },
      ],
      lastDevice: { id: D2, minutes: -1 },
    })
    expect(gate(w, ['devices', 'revoke', D1])).toMatch(/last approved device/)
  })
  test('the device his latest message came from is refused; another runs', () => {
    const w = world({ devices: [...two, { id: D3, name: 'Tablet' }], lastDevice: { id: D1, minutes: -1 } })
    expect(gate(w, ['devices', 'revoke', D1])).toMatch(/message came from/)
    expect(gate(w, ['devices', 'revoke', D2])).toBeUndefined()
  })
  test('no record of his latest device: only a device that was never approved may be revoked', () => {
    const w = world({ devices: [...two, { id: D3, name: 'Old', revoked: true }] })
    expect(gate(w, ['devices', 'revoke', D2])).toMatch(/can't tell which device/)
    expect(gate(w, ['devices', 'revoke', D3])).toBeUndefined() // already revoked
    expect(gate(w, ['devices', 'revoke', 'd_zzzzzzzzzzzzzzzzzzzz'])).toBeUndefined() // never approved
  })
  test('a devices.json that cannot be read: refused', () => {
    const w = world()
    writeFileSync(join(w.home, 'devices.json'), '{nope')
    expect(gate(w, ['devices', 'revoke', D1])).toMatch(/devices\.json/)
  })
})

describe('the audit line', () => {
  test('no secret, url or conn id reaches it', () => {
    const [w, url] = [world(), 'https://example.com/hook/peer/cn_abc123']
    gate(w, ['peer', 'add', 'work', '--url', url, '--secret-file', '/x/work.secret'])
    const raw = readFileSync(join(w.home, 'bridge.log'), 'utf8')
    expect(raw).not.toMatch(/cn_|https?:|whsec_|example\.com|secret-file/)
  })
})

describe('asking for a link code', () => {
  const link = ['peer', 'link', 'work']
  const warning = 'Your agent asked for a link code after getting a message from outside this chat.'
  test('warn even after five minutes or a later arrival, keeping the lock', () => {
    const dirty = (minutes: number) =>
      world({ dedicated: ['trip'], outside: { trip: -30 }, lastDevice: { id: D1, minutes } })
    const hand = world({ handoff: { lead: 'trip', minutes: -1 } })
    for (const w of [dirty(-2), dirty(-20), dirty(-60), world({ taint: true }), hand]) {
      const seen: string[] = []
      const opts = { terminal: false, raw: thread('trip'), cwd: plain(), warn: (l: string) => seen.push(l) }
      expect(agentCliRefusal(w.env, link, opts)).toBeUndefined()
      expect(seen).toEqual([warning])
    }
    expect(gate(world({ lock: true, taint: true }), link)).toBe(SETTINGS_LOCKED)
    expect(gate(dirty(-2), ALL[0]!)).toBeUndefined() // accepting one keeps the five minutes; the four below stay refused
    for (const w of [dirty(-20), dirty(2), hand, world({ taint: true, lastDevice: { id: D1, minutes: -2 } })])
      expect(gate(w, ALL[0]!)).toMatch(/not run for the agent now/)
  })
  test('the hub tells the owner once across the two steps of creating a code', () => {
    const { home } = world({ outside: { general: -1 } })
    const store = new HistoryStore(join(home, 'history.sqlite'))
    const notices: string[] = []
    const ctx = {
      paths: { home },
      store,
      clock: Date,
      config: new ConfigFile(join(home, 'config.json')),
      log: { info() {}, warn() {} },
      transport: { sendDurable: (f: { message: { text: string } }) => notices.push(f.message.text) },
    } as never
    try {
      expect(cliParityRefusal(ctx, 'peer_create', {})?.code).toBe('outside_text')
      expect(cliParityRefusal(ctx, 'peer_create', { for_link: true })).toBeUndefined()
      expect(cliParityRefusal(ctx, 'peer_link_mint', {})).toBeUndefined()
      expect(notices).toEqual([warning])
    } finally {
      store.close()
    }
  })
})
