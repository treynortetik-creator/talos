// Read aloud in pieces (src/speak/chunks.ts, service.ts): a long message is cut at sentence ends with a short first piece, each
// piece is made and listed as soon as it is done ('partial'), the finished answer lists every piece in order plus ONE joined
// file for an app that predates pieces, the kept answer replays with no synthesis, a half-made answer is never served, and a
// long message holds one place in the parallel limit so a tap on another message goes ahead of its next piece.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AttachmentRefT, type MessageT, newId, SPEAK_MAX_PARTS } from '@talos-app/protocol'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { audioDurationMs, canJoin, joinAudio, joinable, sniffAudio } from '../src/speak/audio-join.ts'
import { FIRST_CHUNK_MAX, NEXT_CHUNK_MAX, sentences, speakChunks } from '../src/speak/chunks.ts'
import { SPEAK_PIECES_AHEAD, SpeakService } from '../src/speak/service.ts'
import type { TtsResult } from '../src/tts.ts'
import { MP3_FRAME_BYTES, MP3_FRAME_MS, mp3, mp3Payload } from './fixtures/mp3.ts'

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
  test('a short message is one piece, exactly the text', () => {
    expect(speakChunks('The build passed.')).toEqual(['The build passed.'])
  })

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

  test('"3.5" and "e.g." inside a sentence do not end it; a newline does', () => {
    expect(sentences('Version 3.5 is out. Next line\nLast')).toEqual(['Version 3.5 is out. ', 'Next line\n', 'Last'])
  })

  test('a first sentence longer than the first budget is cut at a clause, else a word', () => {
    const long = `${'word '.repeat(30)}and then, after a pause, ${'more '.repeat(40)}end.`
    const c = speakChunks(long)
    expect(Array.from(c[0] as string).length).toBeLessThanOrEqual(FIRST_CHUNK_MAX)
    expect(words(c.join(' '))).toEqual(words(long))
    const noSpaces = 'x'.repeat(5000)
    const d = speakChunks(noSpaces)
    expect(d.join('')).toBe(noSpaces)
    expect(d.length).toBeLessThanOrEqual(SPEAK_MAX_PARTS)
  })
})

/** 8-bit mono WAV of `n` bytes of `fill` at `rate` samples a second. */
const wav = (n: number, fill: number, rate = 8000) => {
  const b = Buffer.alloc(44 + n, fill)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate, 28)
  b.writeUInt16LE(1, 32)
  b.writeUInt16LE(8, 34)
  b.write('data', 36)
  b.writeUInt32LE(n, 40)
  return b
}

describe('joining and lengths (audio-join.ts)', () => {
  const env = { ffmpeg: undefined, ttsExt: 'wav', ttsTimeoutS: 10 } as unknown as BridgeEnv

  test('two WAV pieces join into one WAV holding both, in order; its length is the sum', async () => {
    const a = join(dir, 'a.wav')
    const b = join(dir, 'b.wav')
    writeFileSync(a, wav(8000, 1))
    writeFileSync(b, wav(4000, 2))
    expect(audioDurationMs(a)).toBe(1000)
    const out = join(dir, 'all.wav')
    expect(await joinAudio(env, [a, b], 'wav', out)).toBe(true)
    const o = readFileSync(out)
    expect(audioDurationMs(out)).toBe(1500)
    expect(o.subarray(44, 44 + 8000).every((x) => x === 1)).toBe(true)
    expect(o.subarray(44 + 8000).every((x) => x === 2)).toBe(true)
  })

  test('WAVs of different formats are not joined (no garbled file)', async () => {
    const a = join(dir, 'a.wav')
    const b = join(dir, 'b.wav')
    writeFileSync(a, wav(800, 1))
    const other = wav(800, 2)
    other.writeUInt32LE(16000, 24)
    writeFileSync(b, other)
    expect(await joinAudio(env, [a, b], 'wav', join(dir, 'x.wav'))).toBe(false)
  })

  test('MP3 pieces: one tag at the front, every audio frame in order, and no piece-level Xing header', async () => {
    const a = join(dir, 'a.mp3')
    const b = join(dir, 'b.mp3')
    writeFileSync(a, mp3('first piece', { id3: true, xing: true, frames: 10 }))
    writeFileSync(b, mp3('second piece', { id3: true, xing: true, frames: 20 }))
    expect(audioDurationMs(a)).toBe(Math.round(10 * MP3_FRAME_MS)) // the Xing frame is no sound
    const out = join(dir, 'all.mp3')
    expect(await joinAudio(env, [a, b], 'mp3', out)).toBe(true)
    const o = readFileSync(out)
    expect(o.length).toBe(12 + 30 * MP3_FRAME_BYTES) // one tag, 30 frames of sound
    expect(o.indexOf('ID3', 3)).toBe(-1)
    expect(o.indexOf('Xing')).toBe(-1)
    expect(mp3Payload(o)).toBe('first piecesecond piece')
    expect(audioDurationMs(out)).toBe(Math.round(30 * MP3_FRAME_MS))
  })

  test.each(['Xing', 'Info'])('recognizes a CRC-protected %s header when counting and joining MP3s', async (marker) => {
    const a = join(dir, 'a.mp3')
    const b = join(dir, 'b.mp3')
    const out = join(dir, 'all.mp3')
    writeFileSync(a, mp3('first piece'))
    const protectedHeader = mp3('second piece', { xing: true, frames: 2 })
    protectedHeader.writeUInt8(0xfa, 1) // MPEG-1 layer III, protection bit cleared
    protectedHeader.fill(0, 36, 38)
    protectedHeader.write(marker, 38, 'latin1') // 4 header bytes, 2 CRC bytes, 32 stereo side-info bytes
    writeFileSync(b, protectedHeader)

    expect(audioDurationMs(b)).toBe(Math.round(2 * MP3_FRAME_MS))
    expect(await joinAudio(env, [a, b], 'mp3', out)).toBe(true)
    const joined = readFileSync(out)
    expect(joined.length).toBe(3 * MP3_FRAME_BYTES)
    expect(joined.indexOf(marker)).toBe(-1)
    expect(mp3Payload(joined)).toBe('first piecesecond piece')
  })

  test('the format is read from the bytes: WAV under .mp3 joins as WAV; text, or a mix, does not join', async () => {
    const a = join(dir, 'a.mp3')
    const b = join(dir, 'b.mp3')
    writeFileSync(a, wav(8000, 1))
    writeFileSync(b, wav(8000, 2))
    expect(sniffAudio(readFileSync(a))).toBe('wav')
    const out = join(dir, 'all.mp3')
    expect(await joinAudio(env, [a, b], 'mp3', out)).toBe(true)
    expect(sniffAudio(readFileSync(out))).toBe('wav')
    expect(audioDurationMs(out)).toBe(2000)
    writeFileSync(b, mp3('x'))
    expect(await joinAudio(env, [a, b], 'mp3', out)).toBe(false) // WAV then MP3: no garbled file
    writeFileSync(a, 'FAKE-AUDIO:some words')
    writeFileSync(b, 'FAKE-AUDIO:more words')
    expect(sniffAudio(readFileSync(a))).toBeNull()
    expect(joinable({ ffmpeg: undefined }, a, 'mp3')).toBe(false)
    expect(await joinAudio(env, [a, b], 'mp3', out)).toBe(false)
    expect(sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2]))).toBeNull() // a frame cut short is not audio
  })

  test('an M4A length comes from its movie header', () => {
    // ftyp, then moov > mvhd v0 with timescale 1000 and duration 2500
    const mvhd = Buffer.alloc(8 + 100)
    mvhd.writeUInt32BE(mvhd.length, 0)
    mvhd.write('mvhd', 4)
    mvhd.writeUInt32BE(1000, 8 + 12)
    mvhd.writeUInt32BE(2500, 8 + 16)
    const moov = Buffer.concat([Buffer.alloc(8), mvhd])
    moov.writeUInt32BE(moov.length, 0)
    moov.write('moov', 4)
    const ftyp = Buffer.alloc(16)
    ftyp.writeUInt32BE(16, 0)
    ftyp.write('ftypM4A ', 4)
    const f = join(dir, 'a.m4a')
    writeFileSync(f, Buffer.concat([ftyp, moov]))
    expect(audioDurationMs(f)).toBe(2500)
    writeFileSync(f, 'not an mp4 at all')
    expect(audioDurationMs(f)).toBeUndefined()
  })

  test('pieces only when they can be joined: ffmpeg, or WAV / MP3 without it', () => {
    expect(canJoin({ ffmpeg: '/usr/bin/ffmpeg', ttsExt: 'aiff' })).toBe(true)
    expect(canJoin({ ffmpeg: undefined, ttsExt: 'mp3' })).toBe(true)
    expect(canJoin({ ffmpeg: undefined, ttsExt: 'aiff' })).toBe(false)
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
  const budgetText = LONG.slice(0, 800)
  const attempts = speakChunks(budgetText).length + 1 // all pieces and a whole-message fallback

  test.each([
    ['warm voice startup and fallback', budgetText, { ttsServe: true }, attempts * (60 + 2 * 120) + 30],
    [
      'FFmpeg transcodes and both join attempts',
      budgetText,
      { ffmpeg: '/unused/ffmpeg' },
      attempts * 2 * 120 + 2 * 120 + 30,
    ],
    ['the longest wait the request can advertise', LONG, { ttsServe: true }, 3600],
  ] as const)('the advertised wait covers %s', async (_label, text, options, waitS) => {
    const r = rig(options)
    const m = r.add(text)
    try {
      expect(await ask(r.svc, m, false)).toMatchObject({ state: 'working', wait_s: waitS })
    } finally {
      r.open()
      await settle()
      r.svc.stop()
    }
  })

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

  test('a kept answer whose pieces are not marked done is not served: the message is made again', async () => {
    const r = rig()
    r.open()
    const m = r.add(LONG)
    await ask(r.svc, m, true)
    await settle()
    expect((await ask(r.svc, m, false)).state).toBe('ready')
    const file = join(dir, 'media', `speak-${m.id.slice(2)}.json`)
    const e = JSON.parse(readFileSync(file, 'utf8'))
    delete e.done
    writeFileSync(file, JSON.stringify(e))
    const n = r.said.length
    const fresh = r.make()
    await ask(fresh, m, true)
    expect(r.said.length).toBeGreaterThan(n) // synthesis started again
  })

  test('a kept answer with pieces but no whole-message file (an older bridge of this kind wrote one) is made again', async () => {
    const r = rig()
    r.open()
    const m = r.add(LONG)
    await ask(r.svc, m, true)
    await settle()
    expect((await ask(r.svc, m, false)).state).toBe('ready')
    const file = join(dir, 'media', `speak-${m.id.slice(2)}.json`)
    const e = JSON.parse(readFileSync(file, 'utf8'))
    delete e.ref
    writeFileSync(file, JSON.stringify(e))
    const n = r.said.length
    const again = await ask(r.make(), m, true)
    expect(again.state === 'ready' && again.media === undefined).toBe(false) // never "ready" with nothing an older app can play
    expect(r.said.length).toBeGreaterThan(n)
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

  test('pieces that cannot be joined (a WAV piece of another rate): the whole message is made once more for the one file', async () => {
    // the second piece comes out at another rate, so the WAVs cannot be put end to end; the last call is the whole text
    const r = rig({ write: (_t, n) => wav(800, 1, n === 1 ? 16000 : 8000) })
    r.open()
    const m = r.add(LONG)
    const pieces = speakChunks(LONG)
    await ask(r.svc, m, true)
    await settle()
    const done = await ask(r.svc, m, false)
    expect(done).toMatchObject({ state: 'ready', done: true })
    expect(done.parts).toHaveLength(pieces.length)
    expect(done.media).toBeDefined() // one playable file for an app that predates pieces
    expect(done.parts?.some((p) => p.media_id === done.media?.media_id)).toBe(false)
    expect(r.said).toEqual([...pieces, LONG]) // the pieces, then the whole text once
    const e = JSON.parse(readFileSync(join(dir, 'media', `speak-${m.id.slice(2)}.json`), 'utf8'))
    expect(e.ref.media_id).toBe(done.media?.media_id)
  })

  test('…and when that whole-text run fails too: a failure, and nothing is kept to be served as finished', async () => {
    const r = rig({ write: (_t, n) => wav(800, 1, n === 1 ? 16000 : 8000) })
    r.open()
    const m = r.add(LONG)
    const n = speakChunks(LONG).length
    const svc = r.svc as unknown as { synth: (...a: unknown[]) => Promise<TtsResult> }
    const real = svc.synth
    let calls = 0
    svc.synth = async (...a: unknown[]) => (++calls > n ? { ok: false, reason: 'timed out' } : real(...a))
    await ask(r.svc, m, true)
    await settle()
    const done = await ask(r.svc, m, false)
    expect(done).toMatchObject({ state: 'failed', reason: 'tts_failed' })
    expect(readdirSync(join(dir, 'media')).some((f) => f === `speak-${m.id.slice(2)}.json`)).toBe(false)
  })

  test('a voice command that writes something other than WAV or MP3 under .mp3 is read in one piece', async () => {
    const r = rig({ write: (t) => Buffer.from(`FAKE-AUDIO:${t}`) })
    r.open()
    const m = r.add(LONG)
    await ask(r.svc, m, true)
    await settle()
    const done = await ask(r.svc, m, false)
    expect(done.state).toBe('ready')
    expect(done.parts).toBeUndefined() // one file, as before pieces
    expect(done.media).toBeDefined()
    expect(r.said.at(-1)).toBe(LONG)
  })

  test('a format the bridge cannot join (no ffmpeg, aiff) is read in one piece, as before', async () => {
    const r = rig({ ext: 'aiff' })
    r.open()
    const m = r.add(LONG)
    const a = await ask(r.svc, m, true)
    expect(a.state).toBe('ready')
    expect(a.parts).toBeUndefined()
    expect(r.said).toHaveLength(1)
  })
})

describe('the parallel limit counts messages, and a new tap goes first', () => {
  test("with one place: a tap on a second message runs before the first message's next piece", async () => {
    const r = rig({ maxParallel: 1 })
    const long = r.add(LONG)
    const short = r.add('Read this short one now.')
    const a = ask(r.svc, long, true)
    await settle()
    expect(r.said).toHaveLength(1)
    const b = ask(r.svc, short, true) // waits for the place
    await settle()
    r.gates.shift()?.() // the long message's first piece is done; its place passes to the tap, not to its own next piece
    await settle()
    expect(r.said[1]).toBe('Read this short one now.')
    r.gates.shift()?.()
    await settle()
    r.clock.fireAll()
    expect((await b).state).toBe('ready')
    expect((await a).state).toBe('partial')
    r.open()
  })
})

describe('with a real ffmpeg: AAC pieces, their lengths and the joined file', () => {
  const ffmpeg = Bun.which('ffmpeg')
  // skip: needs ffmpeg on the machine; the joins without it are covered above
  test.skipIf(!ffmpeg)('each piece is an m4a with its length; the joined m4a is as long as all of them', async () => {
    const { synthesize } = await import('../src/tts.ts')
    const fixture = join(import.meta.dir, 'fixtures', 'fake-tts-wav.ts')
    const env = {
      ttsCmd: [process.execPath, fixture, 'file', '{out}', '{text}'],
      ttsExt: 'wav',
      ttsTimeoutS: 60,
      ffmpeg,
    } as unknown as BridgeEnv
    const paths = { media: join(dir, 'media') } as unknown as BridgePaths
    const pieces = speakChunks(LONG).slice(0, 3)
    const files: string[] = []
    let sum = 0
    for (const [i, p] of pieces.entries()) {
      const r = await synthesize(env, paths, p, `x${i}`)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.ext).toBe('m4a')
      const ms = audioDurationMs(r.path) as number
      expect(Math.abs(ms - Array.from(p).length * 10)).toBeLessThan(150) // 10 ms a character, give or take AAC framing
      sum += ms
      files.push(r.path)
    }
    const out = join(dir, 'media', 'all.m4a')
    expect(await joinAudio(env, files, 'm4a', out)).toBe(true)
    expect(Math.abs((audioDurationMs(out) as number) - sum)).toBeLessThan(200)
  })
})

describe('a waiting tap goes ahead of a waiting next piece', () => {
  test('with one place: B is made, A waits for its next piece, C is tapped: C runs before A goes on', async () => {
    const r = rig({ maxParallel: 1 })
    const a = r.add(LONG)
    const b = r.add(`Second long message. ${LONG}`)
    const c = r.add('A short third one.')
    const pa = ask(r.svc, a, true)
    await settle()
    const pb = ask(r.svc, b, true) // waits for the place
    await settle()
    r.gates.shift()?.() // A's first piece done: the place goes to B's first piece; A's next piece waits
    await settle()
    expect(r.said[1]?.startsWith('Second long message.')).toBe(true)
    const pc = ask(r.svc, c, true) // a tap, waiting too
    await settle()
    r.gates.shift()?.() // B's first piece done: the tap goes before A's (and B's) next piece
    await settle()
    expect(r.said[2]).toBe('A short third one.')
    r.clock.fireAll()
    r.open()
    await Promise.all([pa, pb, pc])
  })
})
