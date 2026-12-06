// The audio files of one read-aloud message: what format a file really is (its first bytes, not its name), how long a piece
// plays (so the app can show the whole length and seek before it has loaded a piece) and the pieces joined into one file (for
// an app that predates pieces: it must still get one file with every word). Joining needs ffmpeg, or pieces the bridge can
// join itself (WAV with one format, MPEG layer III); otherwise the message is read in one piece as before (`canJoin`,
// `joinable`).
import { readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { BridgeEnv } from '../config.ts'
import { runArgv } from '../exec.ts'

/** Formats the bridge joins without ffmpeg. */
const NATIVE_JOIN = new Set(['wav', 'mp3'])

/** Whether pieces made with this setup may be joined into one file: with ffmpeg every piece is AAC (m4a). */
export const canJoin = (env: Pick<BridgeEnv, 'ffmpeg' | 'ttsExt'>): boolean =>
  Boolean(env.ffmpeg) || NATIVE_JOIN.has(env.ttsExt ?? 'mp3')

export type AudioKind = 'wav' | 'mp3' | 'm4a'

/** The format a file really holds, from its first bytes; null when it is none the bridge reads. */
export function sniffAudio(b: Buffer): AudioKind | null {
  if (wavParts(b)) return 'wav'
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return 'm4a'
  if (mp3Frames(b)) return 'mp3'
  return null
}

/** Whether a made piece can be joined with the ones after it (the command's file, sniffed; ffmpeg's AAC is trusted). */
export function joinable(env: Pick<BridgeEnv, 'ffmpeg'>, path: string, ext: string): boolean {
  if (env.ffmpeg && ext === 'm4a') return true
  const b = read(path)
  const k = b ? sniffAudio(b) : null
  return k === 'wav' || k === 'mp3'
}

/** Never read more than this into memory to read a length or join (a piece is seconds of speech, far under it). */
const MAX_BYTES = 64 * 1024 * 1024

function read(path: string): Buffer | null {
  try {
    if (statSync(path).size > MAX_BYTES) return null
    return readFileSync(path)
  } catch {
    return null
  }
}

/** The WAV's format block and its sound data, or null when it is not a plain RIFF WAVE. */
function wavParts(b: Buffer): { fmt: Buffer; data: Buffer } | null {
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return null
  let fmt: Buffer | null = null
  let off = 12
  while (off + 8 <= b.length) {
    const id = b.toString('latin1', off, off + 4)
    const size = b.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'fmt ') fmt = b.subarray(body, Math.min(b.length, body + size))
    if (id === 'data') {
      if (!fmt) return null
      return { fmt, data: b.subarray(body, Math.min(b.length, body + size)) }
    }
    off = body + size + (size % 2)
  }
  return null
}

// ---- MPEG audio layer III (what TTS commands write as .mp3) -------------------------------------------------------------------
const KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }

type Mp3Frame = { off: number; len: number; samples: number; rate: number; side: number }

/** The layer III frame whose header is at `off`, or null. */
function frameAt(b: Buffer, off: number): Mp3Frame | null {
  if (off + 4 > b.length || b[off] !== 0xff || ((b[off + 1] as number) & 0xe0) !== 0xe0) return null
  const h1 = b[off + 1] as number
  const h2 = b[off + 2] as number
  const ver = (h1 >> 3) & 3 // 3 MPEG-1, 2 MPEG-2, 0 MPEG-2.5
  const layer = (h1 >> 1) & 3 // 1 = layer III
  const bri = h2 >> 4
  const sri = (h2 >> 2) & 3
  if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) return null
  const kbps = (ver === 3 ? KBPS_V1 : KBPS_V2)[bri] as number
  const rate = (RATES[ver] as number[])[sri] as number
  const samples = ver === 3 ? 1152 : 576
  const len = Math.floor((samples / 8) * ((kbps * 1000) / rate)) + ((h2 >> 1) & 1)
  const mono = (b[off + 3] as number) >> 6 === 3
  const side = ver === 3 ? (mono ? 17 : 32) : mono ? 9 : 17
  if (off + len > b.length) return null // a cut-off last frame is not audio
  return { off, len, samples, rate, side }
}

/** The ID3v2 tag at the start (or an empty one), the frames after it, and whether the first is a Xing/Info header frame. */
function mp3Frames(b: Buffer): { tag: Buffer; frames: Mp3Frame[]; xing: boolean } | null {
  let off = 0
  if (b.length >= 10 && b.toString('latin1', 0, 3) === 'ID3') {
    const size = [6, 7, 8, 9].reduce((n, i) => (n << 7) | ((b[i] as number) & 0x7f), 0) // syncsafe
    off = 10 + size + ((b[5] as number) & 0x10 ? 10 : 0) // a footer adds ten more
  }
  const tag = b.subarray(0, Math.min(off, b.length))
  const frames: Mp3Frame[] = []
  for (let f = frameAt(b, off); f; f = frameAt(b, off)) {
    frames.push(f)
    off += f.len
  }
  if (frames.length === 0) return null
  const first = frames[0] as Mp3Frame
  const crcBytes = ((b[first.off + 1] as number) & 1) === 0 ? 2 : 0
  const at = first.off + 4 + crcBytes + first.side
  const id = b.toString('latin1', at, at + 4)
  const xing = id === 'Xing' || id === 'Info' || b.toString('latin1', first.off + 36, first.off + 40) === 'VBRI'
  return { tag, frames, xing }
}

/** mvhd's length in milliseconds, from an MP4/M4A file's movie box. */
function mp4DurationMs(b: Buffer): number | undefined {
  const box = (from: number, to: number, want: string): [number, number] | null => {
    let off = from
    while (off + 8 <= to) {
      let size = b.readUInt32BE(off)
      let head = 8
      if (size === 1 && off + 16 <= to) {
        size = Number(b.readBigUInt64BE(off + 8))
        head = 16
      } else if (size === 0) size = to - off
      if (size < head || off + size > to) return null
      if (b.toString('latin1', off + 4, off + 8) === want) return [off + head, off + size]
      off += size
    }
    return null
  }
  const moov = box(0, b.length, 'moov')
  if (!moov) return undefined
  const mvhd = box(moov[0], moov[1], 'mvhd')
  if (!mvhd) return undefined
  const [s, e] = mvhd
  const v = b[s]
  if (v === 0 && s + 20 <= e) {
    const scale = b.readUInt32BE(s + 12)
    const dur = b.readUInt32BE(s + 16)
    return scale > 0 ? Math.round((dur * 1000) / scale) : undefined
  }
  if (v === 1 && s + 32 <= e) {
    const scale = b.readUInt32BE(s + 20)
    const dur = Number(b.readBigUInt64BE(s + 24))
    return scale > 0 ? Math.round((dur * 1000) / scale) : undefined
  }
  return undefined
}

/** How long the file plays, when the bridge can tell (M4A, WAV, MP3 by its frames); undefined otherwise (the app learns it on load). */
export function audioDurationMs(path: string): number | undefined {
  const b = read(path)
  if (!b) return undefined
  try {
    const kind = sniffAudio(b)
    if (kind === 'm4a') return mp4DurationMs(b)
    if (kind === 'wav') {
      const w = wavParts(b)
      if (!w || w.fmt.length < 16) return undefined
      const byteRate = w.fmt.readUInt32LE(8)
      return byteRate > 0 ? Math.round((w.data.length * 1000) / byteRate) : undefined
    }
    if (kind === 'mp3') {
      const m = mp3Frames(b) as NonNullable<ReturnType<typeof mp3Frames>>
      const sound = m.xing ? m.frames.slice(1) : m.frames
      return Math.round(sound.reduce((ms, f) => ms + (f.samples * 1000) / f.rate, 0))
    }
  } catch {
    return undefined // a damaged header: no length, the app reads it from the file
  }
  return undefined
}

function joinWav(files: string[], out: string): boolean {
  const parts = files.map((f) => {
    const b = read(f)
    return b ? wavParts(b) : null
  })
  const first = parts[0]
  if (!first || parts.some((p) => !p?.fmt.equals(first.fmt))) return false
  const data = Buffer.concat(parts.map((p) => (p as { data: Buffer }).data))
  const fmtLen = first.fmt.length
  const head = Buffer.alloc(12 + 8 + fmtLen + (fmtLen % 2) + 8)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(head.length - 8 + data.length, 4)
  head.write('WAVE', 8, 'latin1')
  head.write('fmt ', 12, 'latin1')
  head.writeUInt32LE(fmtLen, 16)
  first.fmt.copy(head, 20)
  const d = 20 + fmtLen + (fmtLen % 2)
  head.write('data', d, 'latin1')
  head.writeUInt32LE(data.length, d + 4)
  writeFileSync(out, Buffer.concat([head, data]), { mode: 0o600 })
  return true
}

/** Keep the first file's tag and every audio frame. A piece's duration header cannot describe the joined file. */
function joinMp3(files: string[], out: string): boolean {
  const bufs: Buffer[] = []
  for (const [i, f] of files.entries()) {
    const b = read(f)
    const m = b ? mp3Frames(b) : null
    if (!b || !m) return false
    if (i === 0) bufs.push(m.tag)
    for (const fr of m.xing ? m.frames.slice(1) : m.frames) bufs.push(b.subarray(fr.off, fr.off + fr.len))
  }
  writeFileSync(out, Buffer.concat(bufs), { mode: 0o600 })
  return true
}

/**
 * Writes `files` (same format, in order) as one file at `out`. With ffmpeg the pieces are AAC and are joined without
 * re-encoding (re-encoded only if that fails). Returns whether `out` now holds the whole message.
 */
export async function joinAudio(env: BridgeEnv, files: string[], ext: string, out: string): Promise<boolean> {
  if (files.length === 0) return false
  try {
    if (env.ffmpeg && ext === 'm4a') {
      const list = `${out}.list.txt`
      writeFileSync(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'\n`).join(''), { mode: 0o600 })
      try {
        const base = [env.ffmpeg, '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list]
        const limit = env.ttsTimeoutS * 1000
        let r = await runArgv([...base, '-c', 'copy', out], limit)
        if (!r.ok) r = await runArgv([...base, '-c:a', 'aac', '-b:a', '48k', '-ac', '1', out], limit)
        return r.ok && statSync(out).size > 0
      } finally {
        try {
          unlinkSync(list)
        } catch {
          // already gone
        }
      }
    }
    // by what the files hold, not their name (a command may write WAV under .mp3)
    const kinds = files.map((f) => {
      const b = read(f)
      return b ? sniffAudio(b) : null
    })
    if (kinds.every((k) => k === 'wav')) return joinWav(files, out)
    if (kinds.every((k) => k === 'mp3')) return joinMp3(files, out)
  } catch {
    return false
  }
  return false
}
