import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadExampleConfig, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { nullLogger } from '../src/log.ts'
import { parseStatusFile, readStatusFile, STATUS_KEYS, STATUS_RELAY_KEYS, StatusWriter } from '../src/status-file.ts'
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
      // start() writes before it returns, before the socket has even connected: no clock is involved
      expect(readStatusFile(statusPath(h.home))?.relay.connected).toBe(false)
      await h.relay.expectFrame('ready', () => true, { direction: 'to_bridge' })
      await waitFor(() => readStatusFile(statusPath(h?.home ?? ''))?.relay.connected === true, 3000, 'connected')
      const s = raw(h.home)
      // the contract the Swift reader and `status --json` depend on: exactly these keys, nothing else
      expect(Object.keys(s).sort()).toEqual([...STATUS_KEYS].sort())
      expect(Object.keys(s.relay as object).sort()).toEqual([...STATUS_RELAY_KEYS].sort())
      expect([typeof s.instance, typeof s.queue_depth, typeof s.permission_relay]).toEqual([
        'string',
        'number',
        'boolean',
      ])
      expect(s.pid).toBe(process.pid)
      expect(s.mode).toBe('live')
      // the governor now, for the Linux supervisor's restart-on-update queue (the harness has no usage limits: ok or off)
      expect(['ok', 'off', 'unknown']).toContain(String(s.governor))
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

  test('last_owner_at changes immediately for a second unread message and a routed message', async () => {
    const home = tempHome()
    writeFileSync(join(home, 'config.json'), JSON.stringify(loadExampleConfig('default')))
    const env = loadEnv({ TALOS_APP_HOME: home, TALOS_APP_BRIDGE: '1', TALOS_APP_RELAY_URL: 'https://example.com' })
    const bridge = await Bridge.create({ env, keyless: true, logger: nullLogger })
    try {
      const times = [1, 2, 3].map((n) => new Date(n * 1000).toISOString())
      const written = times.map((ts, i) => {
        if (i === 2) bridge.ctx.seen.routerOwns('routed')
        bridge.inbound!.afterHandOver(ts, i === 2 ? 'inbox' : 'general', i === 2 ? 'routed' : String(i))
        return raw(home).last_owner_at
      })
      expect(written).toEqual(times)
      expect(readFileSync(statusPath(home), 'utf8')).not.toContain('routed')
    } finally {
      await bridge.stop()
    }
  })

  test('a quiet bridge writes every other beat and a change at once, so the file is never near the 45 s readers allow', () => {
    const path = statusPath(tempHome())
    let [now, beat] = [1e12, () => {}]
    const clock = { now: () => now, clearTimeout: () => {}, setTimeout: (f: () => void) => (beat = f) }
    const snapshot = () => ({ mode: 'live', relay: {}, queue_depth: now < 1e12 + 44_000 ? 0 : 1 }) as never
    const w = new StatusWriter({ path, clock, log: nullLogger, instance: 'i', snapshot })
    w.start()
    const ages = [15, 15, 14, 1, 15, 15].map((s, i) => {
      now += s * 1000
      i === 2 ? w.poke() : beat()
      return (now - Date.parse(raw(join(path, '..')).updated_at as string)) / 1000
    })
    expect(ages).toEqual([15, 0, 0, 1, 0, 15])
  })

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
})
