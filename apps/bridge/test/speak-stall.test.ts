// Read aloud never goes silent halfway (src/speak/service.ts: pieces made ahead, PieceGate; src/tts.ts `failed`). A long
// message is made piece by piece while the first plays. Each voice here runs on a simulated clock (a call ends at its start
// plus its cost; calls at once overlap), and a simulated player starts each piece once the app may see it and the one before
// has ended. The silences after the first piece began must stay under a second for: a voice that loads its model on every
// call (the owner's: about 5 s a call, then faster than it plays), a voice slower than real time, and auto mode whose first
// voice times out (that timeout was paid again on every piece).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AttachmentRefT, type MessageT, newId } from '@talos-app/protocol'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { speakChunks } from '../src/speak/chunks.ts'
import { SPEAK_PIECES_AHEAD, SpeakService } from '../src/speak/service.ts'
import type { TtsResult, TtsStep } from '../src/tts.ts'
import type { VoiceRoute } from '../src/voice/route.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-speak-stall-'))
  mkdirSync(join(dir, 'media'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** About 300 words in sentences, like a long agent answer. */
const LONG = Array.from(
  { length: 30 },
  (_, i) =>
    `Point ${i + 1} of the report covers the build, version 3.5, and the tests that ran overnight on the spare machine.`,
).join(' ')
/** Speech plays at this many characters a second. */
const CHARS_PER_S = 15
const RATE = 1000 // 8-bit mono WAV, samples a second: one byte per millisecond
const soundMs = (text: string) => Math.round((Array.from(text).length / CHARS_PER_S) * 1000)
const wav = (ms: number) => {
  const n = Math.max(1, Math.round((ms * RATE) / 1000))
  const b = Buffer.alloc(44 + n, 1)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(RATE, 24)
  b.writeUInt32LE(RATE, 28)
  b.writeUInt16LE(1, 32)
  b.writeUInt16LE(8, 34)
  b.write('data', 36)
  b.writeUInt32LE(n, 40)
  return b
}

const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }
/** Lets every promise that can run, run (nothing here waits on real time). */
const drain = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}

/** Simulated time: `work(ms)` ends `ms` after it starts; `step()` jumps to the earliest end. */
function simClock() {
  let now = Date.parse('2026-12-01T12:00:00Z')
  const pending: Array<{ at: number; done: () => void }> = []
  return {
    now: () => now,
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
    work: (ms: number) =>
      new Promise<void>((done) => {
        pending.push({ at: now + ms, done })
      }),
    step(): boolean {
      if (pending.length === 0) return false
      pending.sort((a, b) => a.at - b.at)
      const p = pending.shift() as { at: number; done: () => void }
      now = p.at
      p.done()
      return true
    },
  }
}

function rig() {
  const clock = simClock()
  const messages = new Map<string, MessageT>()
  const kept = new Set<string>()
  const env = { ttsCmd: ['voice', '{out}', '{text}'], ttsTimeoutS: 120, ttsExt: 'wav' } as unknown as BridgeEnv
  const paths = { media: join(dir, 'media') } as unknown as BridgePaths
  const deps = {
    env,
    paths,
    store: { getMessage: (id: string) => messages.get(id) },
    media: {
      upload: async (path: string) => {
        const ref = {
          media_id: newId('md'),
          kind: 'audio',
          mime: 'audio/wav',
          size: 1,
          name: path,
          role: 'voice_reply',
        } as unknown as AttachmentRefT
        kept.add(ref.media_id)
        return ref
      },
      hasKept: (id: string) => kept.has(id),
      rehydrate: async () => true,
    },
    clock,
    log,
  }
  const m = {
    id: newId('m'),
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: LONG,
    created_at: '2026-12-01T11:00:00.000Z',
  } as MessageT
  messages.set(m.id, m)
  /** A command voice whose call costs `cost(sound ms)` of simulated time. */
  const voice =
    (cost: (ms: number) => number) =>
    async (_e: unknown, p: BridgePaths, text: string, id: string): Promise<TtsResult> => {
      await clock.work(cost(soundMs(text)))
      const file = join(p.media, `tts-${id}.wav`)
      writeFileSync(file, wav(soundMs(text)))
      return { ok: true, path: file, ext: 'wav', mime: 'audio/wav' }
    }
  return { clock, deps, m, voice }
}

/**
 * Taps Listen, runs the simulated clock to the end, noting when each piece became visible to the app, then plays them: each
 * piece starts when it is visible and the one before has ended. Returns the silences after the first piece began, in seconds,
 * and how long after the tap the first sound came.
 */
async function listen(svc: SpeakService, r: ReturnType<typeof rig>): Promise<{ gaps: number[]; startS: number }> {
  const seen: number[] = []
  const t0 = r.clock.now()
  const look = async () => {
    const a = await svc.request({ message_id: r.m.id, thread_id: r.m.thread_id, fresh: false })
    const parts = 'parts' in a && a.parts ? a.parts : []
    while (seen.length < parts.length) seen.push(r.clock.now())
  }
  void svc.request({ message_id: r.m.id, thread_id: r.m.thread_id, fresh: true })
  await drain()
  for (let i = 0; i < 500; i++) {
    await look()
    if (!r.clock.step()) break
    await drain()
  }
  await drain()
  await look()
  const lens = speakChunks(LONG).map(soundMs)
  expect(lens.length).toBeGreaterThan(3)
  expect(seen.length).toBe(lens.length)
  const gaps: number[] = []
  let end = seen[0] as number
  for (const [i, at] of seen.entries()) {
    const start = Math.max(at, end)
    if (i > 0) gaps.push((start - end) / 1000)
    end = start + (lens[i] as number)
  }
  return { gaps, startS: ((seen[0] as number) - t0) / 1000 }
}

describe('read aloud plays without silences between pieces', () => {
  test('a voice that loads its model on every call (5 s, then 0.4 s a second of sound): the next piece is made while one plays', async () => {
    const r = rig()
    const svc = new SpeakService(r.deps, { synth: r.voice((ms) => 5000 + 0.4 * ms) as never, graceMs: 0 })
    const { gaps, startS } = await listen(svc, r)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(1)
    // and it still starts with the first piece: no waiting for a buffer it does not need
    expect(startS).toBeLessThanOrEqual((5000 + 0.4 * soundMs(speakChunks(LONG)[0] as string)) / 1000)
    svc.stop()
  })

  test('a voice slower than real time (1 s a call, then 1.6 s a second of sound): pieces are held until playing cannot outrun making', async () => {
    const r = rig()
    const svc = new SpeakService(r.deps, { synth: r.voice((ms) => 1000 + 1.6 * ms) as never, graceMs: 0 })
    const { gaps } = await listen(svc, r)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(1)
    svc.stop()
  })

  test('a held voice that fails partway: the pieces it made still reach the app before the failure', async () => {
    const r = rig()
    const slow = r.voice((ms) => 1000 + 1.6 * ms) // slower than real time: the first pieces are held
    let calls = 0
    const synth = async (...a: Parameters<typeof slow>): Promise<TtsResult> => {
      if (++calls === 4) {
        await r.clock.work(10_000) // the fourth piece hangs until its timeout
        return { ok: false, reason: 'timed out' }
      }
      return slow(...a)
    }
    const svc = new SpeakService(r.deps, { synth: synth as never, graceMs: 0 })
    const ask = (fresh: boolean) => svc.request({ message_id: r.m.id, thread_id: r.m.thread_id, fresh })
    const heard = new Set<string>()
    void ask(true)
    await drain()
    let last = await ask(false)
    for (let i = 0; i < 500 && last.state !== 'failed'; i++) {
      for (const p of 'parts' in last && last.parts ? last.parts : []) heard.add(p.media_id)
      r.clock.step()
      await drain()
      last = await ask(false)
    }
    expect(last.state).toBe('failed')
    expect(heard.size).toBeGreaterThanOrEqual(1) // the app played the start ("Only the start of the message was read")
    svc.stop()
  })

  test('a voice faster than real time starts at the first piece', async () => {
    const r = rig()
    const svc = new SpeakService(r.deps, { synth: r.voice((ms) => 300 + 0.3 * ms) as never, graceMs: 0 })
    const { gaps, startS } = await listen(svc, r)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(1)
    expect(startS).toBeLessThanOrEqual((300 + 0.3 * soundMs(speakChunks(LONG)[0] as string)) / 1000)
    svc.stop()
  })

  test('auto mode whose first voice times out: that timeout is not paid again on every piece', async () => {
    const r = rig()
    let timeouts = 0
    const dead = {
      say: async () => {
        timeouts++
        await r.clock.work(10_000) // the first voice's whole timeout, then nothing
        return { ok: false as const, reason: 'timed out' }
      },
    }
    const steps: TtsStep[] = [
      { kind: 'command', ext: 'wav', warm: dead, timeoutS: 10 },
      { kind: 'say', ext: 'wav', timeoutS: 60 },
    ]
    const route = {
      steps: () => steps,
      available: () => true,
      ext: () => 'wav',
      close: () => {},
      say: async (text: string, out: string) => {
        await r.clock.work(200 + 0.3 * soundMs(text)) // the built-in voice: faster than it plays
        writeFileSync(out, wav(soundMs(text)))
        return { ok: true as const }
      },
    }
    const svc = new SpeakService(r.deps, { route: route as unknown as VoiceRoute, graceMs: 0 })
    const { gaps } = await listen(svc, r)
    expect(timeouts).toBeLessThanOrEqual(SPEAK_PIECES_AHEAD) // only the calls already started when it first failed
    expect(Math.max(...gaps)).toBeLessThanOrEqual(1)
    svc.stop()
  })
})
