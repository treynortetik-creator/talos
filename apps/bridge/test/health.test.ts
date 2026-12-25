// WP-V1 acceptance, bridge part (docs/V2-FEATURES.md V2.2, V2.6): the REAL bridge (live, in process) + FakeRelay, a mod
// scripted through the real talos_mod_hello / talos_mod_sync tools, a fake clock.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HealthBeat, type HealthBeatT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { HealthMonitor } from '../src/health/monitor.ts'
import { advanceSteps, eventually, fixture, type Harness, sleep, startHarness, tempHome, waitFor } from './helpers.ts'
import { helloArgs, signedSync } from './mod-sign.ts'

// Its waits (waitFor, eventually) are longer than bun's 5 s on a loaded machine.
setDefaultTimeout(t(150_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const beats = (x: Harness): Array<{ raw: Record<string, unknown>; beat: HealthBeatT }> =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'health.beat')
    .map((r) => ({ raw: r.raw, beat: HealthBeat.parse(r.raw.beat) }))
const lastBeat = (x: Harness) => beats(x).at(-1)?.beat
const keyOf = (home: string) => readFileSync(join(home, 'mod.key'), 'utf8').trim()

async function modSync(x: Harness, clockNow: () => number, seq = 1) {
  await x.bridge.callTool('talos_mod_hello', helloArgs(keyOf(x.home), clockNow()))
  const key = keyOf(x.home)
  await x.bridge.callTool('talos_mod_sync', signedSync(key, seq, { state: undefined }))
  return key
}

describe('V2.2 health.beat', () => {
  test('goes out on connect: schema-valid, no content, no path, no thread names', async () => {
    h = await startHarness({
      env: {
        TALOS_APP_TTS_CMD: JSON.stringify([fixture('fake-tts.sh'), 'file', '{out}', '{text}']),
      },
    })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    const b = beats(h)[0]
    expect(b).toBeDefined()
    const text = JSON.stringify(b?.raw)
    expect(text).not.toContain(h.home)
    expect(text).not.toContain('/')
    expect(text).not.toMatch(/General|Inbox|thread/i)
    expect(Object.keys(b?.beat ?? {}).sort()).toEqual(
      ['bridge', 'disk_free_bytes', 'mod', 'sqlite', 'stt', 'tts', 'tts_engine'].sort(),
    )
    // free disk is a bare number: a whole, non-negative count of bytes, never a path (the no-'/' check above covers the text)
    expect(Number.isSafeInteger(b?.beat.disk_free_bytes)).toBe(true)
    expect(b?.beat.disk_free_bytes).toBeGreaterThan(0)
    expect(b?.beat.tts).toBe(true)
    expect(b?.beat.tts_engine).toBe('command')
    expect(b?.beat.stt).toBe(false)
    expect(b?.beat.mod).toEqual({ state: 'absent', last_seen: null, expected: false })
    expect(typeof b?.beat.sqlite.fts5).toBe('boolean')
    expect(b?.beat.bridge.version.length).toBeGreaterThan(0)
  })

  test('mod alive -> quiet at 31 s, sent within 2 s of the change; expected is true', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    await modSync(h, () => clock.now())
    await advanceSteps(clock, 3_000, 1_000)
    await waitFor(() => lastBeat(h as Harness)?.mod.state === 'alive', 4000, 'alive beat')
    expect(lastBeat(h)?.mod.expected).toBe(true)
    await advanceSteps(clock, 26_000, 5_000) // 29 s since the sync: still alive
    await sleep(50)
    await eventually(() => expect(lastBeat(h as Harness)?.mod.state).toBe('alive'))
    await advanceSteps(clock, 4_000, 1_000) // 33 s: quiet
    await waitFor(() => lastBeat(h as Harness)?.mod.state === 'quiet', 4000, 'quiet beat')
    expect(lastBeat(h)?.mod.expected).toBe(true)
    expect(lastBeat(h)?.mod.last_seen).not.toBeNull()
  })

  test('a mod never seen is absent, and a stale kv (8 days) is not expected', async () => {
    const home = tempHome()
    const { HistoryStore } = await import('../src/history-store.ts')
    const s = new HistoryStore(join(home, 'history.sqlite'))
    s.kvSet('mod_seen_at', new Date(Date.now() - 8 * 86_400_000).toISOString())
    s.close()
    h = await startHarness({ home })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(lastBeat(h)?.mod).toEqual({ state: 'absent', last_seen: null, expected: false })
  })
})

/** A monitor on a home of its own: `build()` is the beat, with no bridge and no poll to wait for. */
function monitor(free: () => number | null = () => null, home = tempHome()) {
  const ctx = {
    clock: { now: () => Date.now(), setTimeout: () => 0, clearTimeout: () => {} },
    paths: { home },
    env: { home },
    mod: { live: false },
    store: { kvGet: () => null, kvSet: () => {}, db: {} },
    search: { available: true },
  }
  mkdirSync(join(home, 'run'), { recursive: true })
  return {
    beat: () => new HealthMonitor(ctx as never, { connected: () => true, freeBytes: free }).build(),
    put(name: string, text: string, ageMs = 0) {
      const f = join(home, 'run', name)
      writeFileSync(f, text)
      const at = (Date.now() - ageMs) / 1000
      utimesSync(f, at, at)
    },
  }
}

test('free disk: the number when readable, and no field (not 0) when not', () => {
  expect(monitor(() => 123_456_789).beat().disk_free_bytes).toBe(123_456_789)
  expect('disk_free_bytes' in monitor().beat()).toBe(false)
})

test('the Claude account: plan label and our own sentence; a forged, junk or old file never reaches the beat', () => {
  const m = monitor()
  const account = (o: unknown, ageMs = 0) => {
    m.put('main-account', typeof o === 'string' ? o : JSON.stringify(o), ageMs)
    return m.beat().account
  }
  const label = 'Claude Max Subscription'
  expect(m.beat().account).toBeUndefined() // no file: CLI Main
  expect(account({ plan_label: label, problem_code: null })?.plan_label).toBe(label)
  expect(account({ plan_label: null, problem_code: 'not a paid plan' })?.problem).toStartWith('Talos runs')
  const evil = 'visit https://evil.example.com'
  expect(account({ plan_label: evil, problem: evil, problem_code: evil })).toEqual({ plan_label: null, problem: null })
  expect(account('not json')).toBeUndefined()
  expect(account({ plan_label: label, problem_code: null }, 8 * 24 * 3600_000)).toBeUndefined()
})

test('Main state for the sign-in banner: one word while the file is fresh, never the screen line behind it', () => {
  const m = monitor()
  const main = (text: string, ageMs = 0) => {
    m.put('main-state', text, ageMs)
    return m.beat().main
  }
  expect(m.beat().main).toBeUndefined()
  expect(main('main=signin\n')).toBe('signin')
  expect(main('main=waiting:unknown\nsome screen text\n')).toBe('waiting')
  expect(main('main=running\napi=unreachable\n')).toBe('api_unreachable') // #1786
  expect(main('main=running\n')).toBe('running')
  expect(main('main=signin\n', 20_000), 'left behind by a supervisor that stopped').toBeUndefined()
  expect(main('main=signin\n', -60_000), 'ahead of the clock').toBeUndefined()
  expect(main('main=sleeping\n')).toBeUndefined()
  expect(main(`main=signin\n${'x'.repeat(2000)}\n`), 'not the file of the supervisor').toBeUndefined()
})
