// D47: the live bridge writes $TALOS_APP_HOME/status.json (DESKTOP-SPEC 6.2), the menu bar reads it. A real Bridge on a
// FakeRelay; the traps are the ones the spec names: a headless process overwriting the live file, a dead bridge leaving a
// fresh-looking file, an old bridge stamping over a newer one, a torn read.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { nullLogger } from '../src/log.ts'
import {
  bridgeLiveness,
  parseStatusFile,
  readStatusFile,
  STATUS_KEYS,
  STATUS_RELAY_KEYS,
  StatusWriter,
} from '../src/status-file.ts'
import { HARNESS_START_MS, type Harness, sleep, startHarness, tempHome, waitFor } from './helpers.ts'

// the harness start and the waits for the file add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const statusPath = (home: string) => join(home, 'status.json')
const raw = (home: string) => JSON.parse(readFileSync(statusPath(home), 'utf8')) as Record<string, unknown>

describe('status.json written by a real live bridge', () => {
  test(
    'appears as soon as the bridge starts, pins its keys, is 0600 and carries no content',
    async () => {
      h = await startHarness({ startBridge: false })
      h.bridge.start()
      // start() writes before it returns, before the socket has even connected: "not connected yet" is itself a fact the
      // menu bar needs. Reading it on the very next line is the "at once" check; no clock is involved.
      expect(readStatusFile(statusPath(h.home))?.relay.connected).toBe(false)
      await h.relay.expectFrame('ready', () => true, { direction: 'to_bridge' })
      await waitFor(() => readStatusFile(statusPath(h?.home ?? ''))?.relay.connected === true, 3000, 'connected')
      const s = raw(h.home)
      // the contract the Swift reader and `status --json` depend on: exactly these keys, nothing else
      expect(Object.keys(s).sort()).toEqual([...STATUS_KEYS].sort())
      expect(Object.keys(s.relay as object).sort()).toEqual([...STATUS_RELAY_KEYS].sort())
      expect(s.v).toBe(1)
      expect(s.pid).toBe(process.pid)
      expect(s.mode).toBe('live')
      expect(typeof s.instance).toBe('string')
      expect(typeof s.queue_depth).toBe('number')
      expect(typeof s.permission_relay).toBe('boolean')
      // the governor now, for the Linux supervisor's restart-on-update queue (the harness has no usage limits: ok or off)
      expect(['ok', 'off', 'unknown']).toContain(String(s.governor))
      expect(Number.isNaN(Date.parse(String(s.updated_at)))).toBe(false)
      expect(Number.isNaN(Date.parse(String(s.started_at)))).toBe(false)
      expect((statSync(statusPath(h.home)).mode & 0o777).toString(8)).toBe('600')
      // content-free: nothing from the relay, the key or the config leaks into it
      const text = readFileSync(statusPath(h.home), 'utf8')
      expect(text).not.toContain(h.relay.bridgeKey.publicKeyB64)
      expect(text).not.toContain(h.relay.httpUrl)
      expect(text).not.toContain('General')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'unseen_oldest_at: null with nothing pending, the time of the oldest untouched owner message, null again once it is read',
    async () => {
      h = await startHarness()
      const home = h.home
      await waitFor(() => readStatusFile(statusPath(home))?.relay.connected === true, 3000, 'connected')
      expect(raw(home).unseen_oldest_at).toBeNull()
      const before = Date.now()
      await h.app.sendMessage('general', 'first')
      await h.waitNotes(1)
      await waitFor(() => readStatusFile(statusPath(home))?.unseen_oldest_at != null, 3000, 'the unseen time')
      const first = String(raw(home).unseen_oldest_at)
      expect(Date.parse(first)).toBeGreaterThanOrEqual(before - 1000)
      // later messages, in the same thread or another, keep the OLDEST time: the age a supervisor measures is the first one's
      await h.app.sendMessage('general', 'second')
      await h.app.sendMessage('inbox', 'third')
      await h.waitNotes(3)
      await sleep(t(150)) // timing-ok: negative window, from the three messages delivered: the oldest time is still the first one's
      expect(raw(home).unseen_oldest_at).toBe(first)
      // the agent picking it up
      await h.bridge.callTool('reply', { thread_id: 'general', text: 'on it' })
      await waitFor(() => raw(home).unseen_oldest_at === null, 3000, 'unseen cleared')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'last_owner_at: null before the owner writes, then the newest message time, changing with each message (the Mac updater postpones on it)',
    async () => {
      h = await startHarness()
      const home = h.home
      await waitFor(() => readStatusFile(statusPath(home))?.relay.connected === true, 3000, 'connected')
      expect(raw(home).last_owner_at).toBeNull()
      await h.app.sendMessage('general', 'first')
      await h.waitNotes(1)
      await waitFor(() => readStatusFile(statusPath(home))?.last_owner_at != null, 3000, 'the owner time')
      const first = String(raw(home).last_owner_at)
      await sleep(5)
      await h.app.sendMessage('inbox', 'second')
      await h.waitNotes(2)
      await waitFor(() => readStatusFile(statusPath(home))?.last_owner_at !== first, 3000, 'a newer owner time')
      // only a time: no text, thread or id of the message
      const text = readFileSync(statusPath(home), 'utf8')
      expect(text).not.toContain('second')
      expect(parseStatusFile({ ...JSON.parse(text), last_owner_at: 'not a time' })?.last_owner_at).toBeNull()
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'relay.connected flips to false when the socket drops, with the close code, and back to true on reconnect',
    async () => {
      // the waits add up to 42 s (connected 9, the flip 9, the reconnect 24, each at its x3), plus the harness start
      h = await startHarness({ bridge: { random: () => 0 } })
      const home = h.home
      await waitFor(() => readStatusFile(statusPath(home))?.relay.connected === true, 3000, 'connected')
      expect(readStatusFile(statusPath(home))?.relay.last_connect_at).toBeTruthy()
      h.relay.dropBridge()
      await waitFor(
        () => readStatusFile(statusPath(home))?.relay.connected === false,
        3000,
        'connected to flip to false',
      )
      expect(typeof readStatusFile(statusPath(home))?.relay.last_close_code).toBe('number')
      await waitFor(() => readStatusFile(statusPath(home))?.relay.connected === true, 8000, 'connected again')
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    '4409: one last superseded snapshot, then the old bridge never writes again',
    async () => {
      h = await startHarness({ bridge: { random: () => 0 } })
      const home = h.home
      await waitFor(() => readStatusFile(statusPath(home))?.relay.connected === true, 3000, 'connected')
      h.relay.kickBridge(4409)
      await waitFor(() => readStatusFile(statusPath(home))?.mode === 'superseded', 3000, 'superseded')
      expect(readStatusFile(statusPath(home))?.relay.last_close_code).toBe(4409)
      const frozen = readFileSync(statusPath(home), 'utf8')
      // The superseded bridge asks back in as a standby after backoffMs(0) = 800 ms (random 0); this fake relay has no newer bridge
      // to turn it away, so it rejoins then and writes again, by design. The window has to end before that, so it is not scaled.
      await sleep(400) // timing-ok: product timing: shorter than the 800 ms standby rejoin
      expect(readFileSync(statusPath(home), 'utf8')).toBe(frozen)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a headless process on the same home (talos-app post) never overwrites the live bridge file',
    async () => {
      h = await startHarness()
      const home = h.home
      await waitFor(() => readStatusFile(statusPath(home))?.relay.connected === true, 3000, 'connected')
      const before = readFileSync(statusPath(home), 'utf8')
      const env = loadEnv({
        TALOS_APP_HOME: home,
        TALOS_APP_RELAY_URL: h.relay.httpUrl,
      })
      const headless = await Bridge.create({ env, headless: true, logger: nullLogger })
      try {
        expect(headless.live).toBe(false)
        await headless.callTool('reply', { thread_id: 'general', text: 'from a job' })
        headless.start() // a no-op without a socket
        await headless.poll()
        await sleep(t(250)) // timing-ok: negative window, from the headless poll returning: the live file is not touched
      } finally {
        await headless.stop()
      }
      expect(readFileSync(statusPath(home), 'utf8')).toBe(before)
    },
    HARNESS_START_MS + t(30_000),
  )
})

describe('StatusWriter ownership and heartbeat', () => {
  const clockAt = (t: { ms: number }) => ({
    now: () => t.ms,
    setTimeout: (fn: () => void, ms: number) => {
      timers.push({ at: t.ms + ms, fn })
      return timers.length
    },
    clearTimeout: () => {},
  })
  const timers: Array<{ at: number; fn: () => void }> = []
  const snap = () => ({
    mode: 'live' as const,
    relay: { connected: true, last_connect_at: null, last_close_code: null },
    queue_depth: 0,
    unseen_oldest_at: null,
    permission_relay: false,
    permission_relay_declared: false,
  })

  test('heartbeat: the file is rewritten every 15 s so a frozen bridge goes stale', () => {
    const home = tempHome()
    const t = { ms: Date.parse('2026-11-01T10:00:00Z') }
    timers.length = 0
    const w = new StatusWriter({
      path: statusPath(home),
      clock: clockAt(t),
      log: nullLogger,
      instance: 'a',
      snapshot: snap,
    })
    w.start()
    expect(readStatusFile(statusPath(home))?.updated_at).toBe('2026-11-01T10:00:00.000Z')
    t.ms += 15_000
    timers[0]?.fn()
    expect(readStatusFile(statusPath(home))?.updated_at).toBe('2026-11-01T10:00:15.000Z')
    w.stop()
  })
})

describe('reading the file', () => {
  const live = (over: Record<string, unknown> = {}) => ({
    v: 1,
    pid: 4242,
    instance: 'i',
    started_at: '2026-11-01T10:00:00.000Z',
    mode: 'live',
    relay: { connected: true, last_connect_at: null, last_close_code: null },
    queue_depth: 0,
    unseen_oldest_at: null,
    permission_relay: false,
    permission_relay_declared: false,
    updated_at: '2026-11-01T10:00:00.000Z',
    ...over,
  })

  test('a dead pid beats a fresh-looking file', () => {
    const home = tempHome()
    writeFileSync(statusPath(home), JSON.stringify(live()))
    const now = Date.parse('2026-11-01T10:00:05Z')
    expect(bridgeLiveness(statusPath(home), now, () => false).state).toBe('dead')
    expect(bridgeLiveness(statusPath(home), now, () => true).state).toBe('live')
  })

  test('a torn or half-written file is "none", never a guess', () => {
    const home = tempHome()
    writeFileSync(statusPath(home), '{"v":1,"pid":42,"mo')
    expect(bridgeLiveness(statusPath(home), Date.now(), () => true).state).toBe('none')
    expect(
      parseStatusFile({ v: 2, pid: 1, mode: 'live', relay: { connected: true }, updated_at: new Date().toISOString() }),
    ).toBeUndefined()
  })
})
