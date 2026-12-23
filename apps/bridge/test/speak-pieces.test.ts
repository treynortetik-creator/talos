// Read aloud in pieces (src/speak/chunks.ts, service.ts): a long message is cut at sentence ends with a short first piece, each
// piece is made and listed as soon as it is done ('partial'), the finished answer lists every piece in order plus ONE joined
// file for an app that predates pieces, the kept answer replays with no synthesis, a half-made answer is never served, and a
// long message holds one place in the parallel limit so a tap on another message goes ahead of its next piece.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AttachmentRefT, type MessageT, newId } from '@talos-app/protocol'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { FIRST_CHUNK_MAX, NEXT_CHUNK_MAX, speakChunks } from '../src/speak/chunks.ts'
import { SPEAK_PIECES_AHEAD, SpeakService } from '../src/speak/service.ts'
import type { TtsResult } from '../src/tts.ts'
import { mp3, mp3Payload } from './fixtures/mp3.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-speak-pieces-'))
  mkdirSync(join(dir, 'media'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const words = (s: string) => s.split(/\s+/).filter(Boolean)
/** About 300 words in sentences of mixed length, like a long agent answer. */
const LONG = Array.from(
  { length: 30 },
  (_, i) =>
    `Point ${i + 1} of the report covers the build, version 3.5, and the tests that ran overnight on the spare machine.`,
).join(' ')

describe('the cut (chunks.ts)', () => {
  test('a 300-word message: a short first piece, growing pieces at sentence ends, no word lost or repeated', () => {
    expect(words(LONG).length).toBeGreaterThanOrEqual(300)
    const c = speakChunks(LONG)
    expect(c.length).toBeGreaterThan(2)
    expect(Array.from(c[0] as string).length).toBeLessThanOrEqual(FIRST_CHUNK_MAX)
    for (const p of c) expect(Array.from(p).length).toBeLessThanOrEqual(NEXT_CHUNK_MAX)
    for (const p of c.slice(0, -1)) expect(p.endsWith('.')).toBe(true) // sentence ends, never mid-word
    // pieces grow: the later ones hold several sentences
    expect(Math.max(...c.slice(1).map((p) => Array.from(p).length))).toBeGreaterThan(
      3 * Array.from(c[0] as string).length,
    )
    expect(words(c.join(' '))).toEqual(words(LONG))
  })
})

// ---- the service ---------------------------------------------------------------------------------------------------------

function fakeClock() {
  const now = Date.parse('2026-11-01T12:00:00Z')
  const timers = new Map<number, () => void>()
  let n = 0
  return {
    now: () => now,
    setTimeout: (fn: () => void) => {
      timers.set(++n, fn)
      return n
    },
    clearTimeout: (h: unknown) => void timers.delete(h as number),
    fireAll: () => {
      for (const [k, f] of [...timers]) {
        timers.delete(k)
        f()
      }
    },
  }
}

const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }

function rig(
  o: {
    maxParallel?: number
    ext?: string
    write?: (text: string, n: number) => Buffer
    ttsServe?: boolean
    ffmpeg?: string
  } = {},
) {
  const clock = fakeClock()
  const messages = new Map<string, MessageT>()
  const kept = new Set<string>()
  const said: string[] = []
  const gates: Array<() => void> = []
  let gated = true
  const env = {
    ttsCmd: ['say', '{text}'],
    ttsTimeoutS: 120,
    ttsExt: o.ext ?? 'mp3',
    ttsServe: o.ttsServe,
    ffmpeg: o.ffmpeg,
  } as unknown as BridgeEnv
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
          mime: 'audio/mpeg',
          size: readFileSync(path).length,
          name: 'read-aloud.mp3',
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
  const synth = async (_e: unknown, p: BridgePaths, text: string, id: string): Promise<TtsResult> => {
    said.push(text)
    const file = join(p.media, `tts-${id}.mp3`)
    writeFileSync(file, (o.write ?? ((t: string) => mp3(`[${t}]`)))(text, said.length))
    const done: TtsResult = { ok: true, path: file, ext: 'mp3', mime: 'audio/mpeg' }
    if (!gated) return done
    return new Promise<TtsResult>((resolve) => gates.push(() => resolve(done)))
  }
  const make = () => new SpeakService(deps, { ...o, synth })
  const svc = make()
  return {
    svc,
    make,
    clock,
    said,
    gates,
    kept,
    open: () => {
      gated = false
      for (const g of gates.splice(0)) g()
    },
    add(text: string) {
      const m = {
        id: newId('m'),
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        text,
        created_at: '2026-11-01T11:00:00.000Z',
      } as MessageT
      messages.set(m.id, m)
      return m
    },
  }
}
const settle = () => new Promise((r) => setTimeout(r, 20))
const ask = (s: SpeakService, m: MessageT, fresh: boolean) =>
  s.request({ message_id: m.id, thread_id: m.thread_id, fresh })

describe('a long message is read in pieces', () => {
  test('the first piece is listed as soon as it is made; the rest follow in order; the end lists all plus one joined file', async () => {
    const r = rig()
    const m = r.add(LONG)
    const pieces = speakChunks(LONG)
    const first = ask(r.svc, m, true)
    await settle()
    expect(r.said).toEqual(pieces.slice(0, SPEAK_PIECES_AHEAD)) // the first piece and the one after it are made at once
    r.gates.shift()?.()
    const a = await first // answered at the first piece, inside the grace (no timer fired)
    expect(a).toMatchObject({ state: 'partial', done: false })
    expect(a.parts).toHaveLength(1)
    expect(a.media).toBeUndefined() // an older app reads 'partial' as 'working' and keeps asking
    expect(a.wait_s).toBeGreaterThan(2 * 120 + 30) // every piece has its own limit: the app's clock outlasts them
    // the place the first piece held goes to the piece after the two already started, and a follow-up ask sees the second when it is done
    await settle()
    expect(r.said).toHaveLength(SPEAK_PIECES_AHEAD + 1)
    r.gates.shift()?.()
    await settle()
    const b = await ask(r.svc, m, false)
    expect(b.state).toBe('partial')
    expect(b.parts?.slice(0, 1)).toEqual(a.parts as AttachmentRefT[]) // the list only grows; earlier refs never change
    expect(b.parts).toHaveLength(2)
    r.open()
    await settle()
    const done = await ask(r.svc, m, false)
    expect(done).toMatchObject({ state: 'ready', done: true })
    expect(done.parts).toHaveLength(pieces.length)
    expect(r.said).toEqual(pieces) // each piece once, in order: nothing repeated or lost
    // the joined file is the whole message, for an app that predates pieces
    const joined = readdirSync(join(dir, 'media')).find((f) => f.endsWith('-all.mp3'))
    const whole = readFileSync(join(dir, 'media', joined as string))
    expect(done.media?.size).toBe(whole.length)
    expect(mp3Payload(whole)).toBe(pieces.map((p) => `[${p}]`).join(''))
  })

  test('a finished message replays from the kept answer with no synthesis (a new service: a restart)', async () => {
    const r = rig()
    r.open()
    const m = r.add(LONG)
    const one = await ask(r.svc, m, true)
    await settle()
    const done = await ask(r.svc, m, false)
    expect(done.state).toBe('ready')
    expect(one.state).not.toBe('failed')
    const n = r.said.length
    const again = await ask(r.make(), m, true)
    expect(again).toMatchObject({ state: 'ready', done: true })
    expect(again.parts).toEqual(done.parts as AttachmentRefT[])
    expect(again.media).toEqual(done.media as AttachmentRefT)
    expect(r.said.length).toBe(n)
  })

  test('a piece that fails mid-way ends in a failure in words; the pieces so far were already listed', async () => {
    const r = rig()
    const m = r.add(LONG)
    const first = ask(r.svc, m, true)
    await settle()
    r.gates.shift()?.()
    expect((await first).parts).toHaveLength(1)
    await settle()
    // the second piece's command fails
    const svc = r.svc as unknown as { synth: (...a: unknown[]) => Promise<TtsResult> }
    svc.synth = async () => ({ ok: false, reason: 'timed out' })
    for (const g of r.gates.splice(0)) g() // let the pieces already started go: their results do not matter, the next one fails
    await settle()
    let a = await ask(r.svc, m, false)
    for (let i = 0; i < 5 && a.state !== 'failed'; i++) {
      await settle()
      a = await ask(r.svc, m, false)
    }
    expect(a).toMatchObject({ state: 'failed', reason: 'tts_failed' })
    expect(a.message).toContain('timed out')
  })
})
