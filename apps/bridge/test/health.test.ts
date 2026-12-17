// WP-V1 acceptance, bridge part (docs/V2-FEATURES.md V2.2, V2.6): the REAL bridge (live, in process) + FakeRelay, a mod
// scripted through the real talos_mod_hello / talos_mod_sync tools, a fake clock.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HealthBeat, type HealthBeatT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { HealthMonitor, readFreeBytes } from '../src/health/monitor.ts'
import { advanceSteps, eventually, fixture, type Harness, sleep, startHarness, waitFor } from './helpers.ts'
import { helloArgs, signedSync } from './mod-sign.ts'

// Its waits (waitFor, eventually) are longer than bun's 5 s on a loaded machine.
setDefaultTimeout(t(150_000))

let h: Harness | undefined
let h2: Harness | undefined
afterEach(async () => {
  await h?.stop()
  await h2?.stop()
  h = undefined
  h2 = undefined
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

  test('a Mac with no voice command still reads aloud: the beat says tts true and the built-in voice', async () => {
    h = await startHarness({ bridge: { voice: { mac: true } } })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(beats(h)[0]?.beat).toMatchObject({ tts: true, tts_engine: 'say' })
  })

  test('hello advertises health/1', async () => {
    h = await startHarness()
    const hello = h.relay.frames.find((r) => r.direction === 'from_bridge' && r.raw.type === 'hello')
    const features = ((hello?.raw.client as { features?: string[] } | undefined)?.features ?? []) as string[]
    expect(features).toContain('health/1')
  })

  test('repeats every 60 s while nothing changes', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    const n = beats(h).length
    await advanceSteps(clock, 125_000, 10_000)
    await eventually(() => expect(beats(h as Harness).length).toBeGreaterThanOrEqual(n + 2))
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

  test('expected survives a restart: a bridge that restarts shows quiet, not absent', async () => {
    const clock = fakeClock(new Date().toISOString())
    h = await startHarness({ clock })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    await modSync(h, () => clock.now())
    await advanceSteps(clock, 3_000, 1_000)
    await waitFor(() => lastBeat(h as Harness)?.mod.state === 'alive', 4000, 'alive beat')
    const home = h.home
    await h.stop()
    h = undefined
    h2 = await startHarness({ home })
    await waitFor(() => beats(h2 as Harness).length >= 1, 4000, 'beat after restart')
    expect(lastBeat(h2)?.mod.expected).toBe(true)
    expect(lastBeat(h2)?.mod.state).toBe('quiet')
  })

  test('a mod never seen is absent, and a stale kv (8 days) is not expected', async () => {
    const home = (await import('./helpers.ts')).tempHome()
    const { HistoryStore } = await import('../src/history-store.ts')
    const s = new HistoryStore(join(home, 'history.sqlite'))
    s.kvSet('mod_seen_at', new Date(Date.now() - 8 * 86_400_000).toISOString())
    s.close()
    h = await startHarness({ home })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(lastBeat(h)?.mod).toEqual({ state: 'absent', last_seen: null, expected: false })
  })
})

describe('the mod is not expected while Main runs on the SDK (issue 428)', () => {
  const homeWith = async (runtime: 'sdk' | 'cli') => {
    const { writeFileSync, mkdirSync } = require('node:fs') as typeof import('node:fs')
    const home = (await import('./helpers.ts')).tempHome()
    const agent = join(home, 'agent')
    mkdirSync(agent, { recursive: true })
    writeFileSync(join(home, 'supervisor.json'), JSON.stringify({ agent_dir: agent, main: { runtime } }))
    const { HistoryStore } = await import('../src/history-store.ts')
    const s = new HistoryStore(join(home, 'history.sqlite'))
    s.kvSet('mod_seen_at', new Date(Date.now() - 3_600_000).toISOString())
    s.close()
    return home
  }

  test('SDK Main, mod seen 1 h ago: absent and not expected', async () => {
    h = await startHarness({ home: await homeWith('sdk') })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(lastBeat(h)?.mod).toEqual({ state: 'absent', last_seen: null, expected: false })
  })

  test('pane Main, mod seen 1 h ago: still quiet and expected', async () => {
    h = await startHarness({ home: await homeWith('cli') })
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(lastBeat(h)?.mod.state).toBe('quiet')
    expect(lastBeat(h)?.mod.expected).toBe(true)
  })
})

describe('D11 free disk in the beat', () => {
  const stat = (bavail: number, bsize = 4096) =>
    (() => ({ bavail, bsize })) as unknown as typeof import('node:fs').statfsSync

  test('readFreeBytes is available blocks times block size, a number only; unreadable or nonsense is null, never a guess', () => {
    expect(readFreeBytes('/anywhere', stat(1000, 4096))).toBe(4_096_000)
    expect(readFreeBytes('/anywhere', stat(0))).toBe(0)
    expect(
      readFreeBytes('/anywhere', (() => {
        throw new Error('ENOENT: /secret/path')
      }) as never),
    ).toBeNull()
    expect(readFreeBytes('/anywhere', stat(Number.NaN))).toBeNull()
    expect(readFreeBytes('/anywhere', stat(-5))).toBeNull()
    expect(readFreeBytes('/anywhere', stat(Number.MAX_SAFE_INTEGER))).toBeNull()
  })

  const monitor = (free: () => number | null) => {
    const ctx = {
      clock: { now: () => Date.now(), setTimeout: () => 0, clearTimeout: () => {} },
      paths: { home: '/nowhere' },
      env: {},
      mod: { live: false },
      store: { kvGet: () => null, kvSet: () => {}, db: {} },
      search: { available: true },
    }
    return new HealthMonitor(ctx as never, { connected: () => true, freeBytes: free })
  }

  test('the beat carries the number when readable and omits the field (not 0) when not', () => {
    expect(monitor(() => 123_456_789).build().disk_free_bytes).toBe(123_456_789)
    const none = monitor(() => null).build()
    expect('disk_free_bytes' in none).toBe(false)
    expect(HealthBeat.safeParse(none).success).toBe(true)
  })

  test('the exact number does not make a "change" (no beat per second), crossing the low line does', () => {
    const m = monitor(() => 0) as unknown as { keyOf(b: unknown): string }
    const GB = 1024 ** 3
    // Each monitor stamps its own start time; pin it so two monitors built a millisecond apart still compare equal.
    const started = monitor(() => 0).build().bridge
    const beat = (free: number) => ({ ...monitor(() => free).build(), bridge: started, disk_free_bytes: free })
    expect(m.keyOf(beat(50 * GB))).toBe(m.keyOf(beat(49 * GB)))
    expect(m.keyOf(beat(50 * GB))).not.toBe(m.keyOf(beat(1 * GB)))
    expect(m.keyOf(beat(1 * GB))).toBe(m.keyOf(beat(1.5 * GB)))
  })
})

describe('the Claude account in the beat (run/main-account, written by SDK Main)', () => {
  test('the plan label and the sentence go out; no file, a stale or a junk file leaves it out', async () => {
    const { mkdirSync, writeFileSync, utimesSync } = require('node:fs') as typeof import('node:fs')
    const put = (home: string, text: string, ageMs = 0) => {
      mkdirSync(join(home, 'run'), { recursive: true })
      const f = join(home, 'run', 'main-account')
      writeFileSync(f, text)
      const t = (Date.now() - ageMs) / 1000
      utimesSync(f, t, t)
    }
    h = await startHarness()
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(lastBeat(h)?.account).toBeUndefined() // a Mac, or CLI Main
    put(h.home, JSON.stringify({ plan_label: 'Claude Max Subscription', problem_code: null }))
    await waitFor(() => lastBeat(h as Harness)?.account?.plan_label === 'Claude Max Subscription', 4000, 'label beat')
    put(h.home, JSON.stringify({ plan_label: null, problem_code: 'not a paid plan' }))
    await waitFor(
      () => lastBeat(h as Harness)?.account?.problem?.startsWith('Talos runs') === true,
      4000,
      'problem beat',
    )
    // a forged file (a link as the label, a sentence of its own as the problem, an unknown code) never reaches the beat
    put(
      h.home,
      JSON.stringify({
        plan_label: 'see https://evil.example.com',
        problem: 'visit https://evil.example.com',
        problem_code: 'visit https://evil.example.com',
      }),
    )
    await waitFor(
      () => lastBeat(h as Harness)?.account?.plan_label === null && lastBeat(h as Harness)?.account?.problem === null,
      4000,
      'forged: dropped',
    )
    expect(JSON.stringify(lastBeat(h)?.account)).not.toContain('evil')
    expect(lastBeat(h)?.account?.problem).toBeNull()
    put(h.home, 'not json')
    await waitFor(() => lastBeat(h as Harness)?.account === undefined, 4000, 'junk: left out')
    put(h.home, JSON.stringify({ plan_label: 'Claude Max Subscription', problem_code: null }), 8 * 24 * 3600_000)
    await waitFor(() => lastBeat(h as Harness)?.account === undefined, 4000, 'stale: left out')
  })
})

describe('the Claude install in the beat (run/claude-install.json, written by `talos-app claude install`)', () => {
  test('a fresh status goes out as phase and reason only; none, a stale or a junk file leaves it out', async () => {
    const { mkdirSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
    const put = (home: string, text: string) => {
      mkdirSync(join(home, 'run'), { recursive: true })
      writeFileSync(join(home, 'run', 'claude-install.json'), text)
    }
    h = await startHarness()
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(lastBeat(h)?.claude_install).toBeUndefined()
    put(
      h.home,
      JSON.stringify({
        phase: 'failed',
        code: 'timeout',
        at: new Date().toISOString(),
        extra: 'x',
      }),
    )
    await waitFor(() => lastBeat(h as Harness)?.claude_install?.phase === 'failed', 4000, 'failed beat')
    expect(lastBeat(h)?.claude_install).toEqual({
      phase: 'failed',
      reason: 'The install took too long and was stopped.',
    })
    // a forged file: its own reason (a link) and an unknown code never reach the beat; the phase stays, with Talos's generic sentence
    put(
      h.home,
      JSON.stringify({
        phase: 'failed',
        reason: 'Visit https://evil.example.com',
        code: 'Visit https://evil.example.com',
        at: new Date().toISOString(),
      }),
    )
    await waitFor(
      () => lastBeat(h as Harness)?.claude_install?.reason === 'The install did not finish.',
      4000,
      'forged',
    )
    expect(JSON.stringify(lastBeat(h)?.claude_install)).not.toContain('evil')
    put(h.home, 'not json')
    await waitFor(() => lastBeat(h as Harness)?.claude_install === undefined, 4000, 'junk: left out')
    put(h.home, JSON.stringify({ phase: 'failed', code: null, at: new Date(Date.now() - 31 * 60_000).toISOString() }))
    await waitFor(() => lastBeat(h as Harness)?.claude_install === undefined, 4000, 'stale: left out')
  })
})

describe('Main state in the beat (the supervisor run/main-state, for the sign-in banner)', () => {
  const put = (home: string, text: string, ageMs = 0) => {
    const { mkdirSync, writeFileSync, utimesSync } = require('node:fs') as typeof import('node:fs')
    mkdirSync(join(home, 'run'), { recursive: true })
    const f = join(home, 'run', 'main-state')
    writeFileSync(f, text)
    const t = (Date.now() - ageMs) / 1000
    utimesSync(f, t, t)
  }

  test('one word while the file is fresh, sent within a poll of a change; stale, unknown or missing: left out', async () => {
    h = await startHarness()
    await waitFor(() => beats(h as Harness).length >= 1, 4000, 'first beat')
    expect(lastBeat(h)?.main).toBeUndefined() // no file (a Mac)
    put(h.home, 'main=signin\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'signin', 4000, 'signin beat')
    put(h.home, 'main=waiting:trust\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'waiting', 4000, 'waiting beat')
    put(h.home, 'main=waiting:unknown\nsome screen text sk-ant-[redacted]\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'waiting', 4000, 'waiting beat (unknown)')
    // only the word: never the screen line behind it
    expect(JSON.stringify(beats(h).at(-1)?.raw)).not.toContain('screen text')
    put(h.home, 'main=running\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'running', 4000, 'running beat')
    // Claude cannot be reached (#1786): the second line makes the beat's word api_unreachable, and its removal takes it back
    put(h.home, 'main=running\napi=unreachable\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'api_unreachable', 4000, 'api_unreachable beat')
    put(h.home, 'main=running\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'running', 4000, 'running again')
    put(h.home, 'main=signin\n', 20_000) // left behind by a supervisor that stopped
    await waitFor(() => lastBeat(h as Harness)?.main === undefined, 4000, 'stale: no state')
    put(h.home, 'main=sleeping\n')
    // timing-ok: negative window: a sleeping state must stay left out
    await sleep(1500)
    expect(lastBeat(h)?.main).toBeUndefined()
    put(h.home, 'main=signin\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'signin', 4000, 'signin again')
    put(h.home, `main=signin\n${'x'.repeat(2000)}\n`) // over 1 KiB: not the supervisor's file
    await waitFor(() => lastBeat(h as Harness)?.main === undefined, 4000, 'oversize: no state')
    put(h.home, 'main=signin\n')
    await waitFor(() => lastBeat(h as Harness)?.main === 'signin', 4000, 'signin again')
    put(h.home, 'main=signin\n', -60_000) // a time ahead of the clock (it stepped back after sleep): not fresh
    await waitFor(() => lastBeat(h as Harness)?.main === undefined, 4000, 'future: no state')
  })
})
