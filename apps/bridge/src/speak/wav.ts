// Raw speech, the way read aloud joins it: pieces of one message arrive as plain 16-bit WAV, are cut at both ends, laid one after
// the other as samples and encoded once. Nothing is decoded and encoded twice, so no join has anything to hear (each AAC file
// carries its own start and end padding, which is what made a gap at every join when pieces were encoded first and joined after).
import { readFileSync, statSync, writeFileSync } from 'node:fs'

export type Wav = { rate: number; samples: Int16Array }

/** Never read more than this into memory (a piece is seconds of speech, far under it). */
const MAX_BYTES = 64 * 1024 * 1024
/** Below this (about -45 dBFS) a sample counts as silence at the ends of a piece. */
const QUIET = 190
/** What stays of the quiet before the first word and after the last: the pause between two joined pieces is the sum of both. */
const KEEP_BEFORE_S = 0.02
const KEEP_AFTER_S = 0.18

/** A mono 16-bit PCM WAV, or null (any other format, a damaged header, a file too big). */
export function readWav(path: string): Wav | null {
  try {
    if (statSync(path).size > MAX_BYTES) return null
    const b = readFileSync(path)
    if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return null
    let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null
    for (let off = 12; off + 8 <= b.length; ) {
      const id = b.toString('latin1', off, off + 4)
      const size = b.readUInt32LE(off + 4)
      const body = off + 8
      if (id === 'fmt ' && size >= 16)
        fmt = {
          tag: b.readUInt16LE(body),
          channels: b.readUInt16LE(body + 2),
          rate: b.readUInt32LE(body + 4),
          bits: b.readUInt16LE(body + 14),
        }
      if (id === 'data') {
        if (fmt?.tag !== 1 || fmt.channels !== 1 || fmt.bits !== 16 || fmt.rate < 8000) return null
        const end = Math.min(b.length, body + size)
        const n = (end - body) >> 1
        const samples = new Int16Array(n)
        for (let i = 0; i < n; i++) samples[i] = b.readInt16LE(body + 2 * i)
        return n > 0 ? { rate: fmt.rate, samples } : null
      }
      off = body + size + (size % 2)
    }
  } catch {
    // unreadable: not a piece we can join
  }
  return null
}

export function writeWav(path: string, w: Wav): void {
  const data = Buffer.from(w.samples.buffer, w.samples.byteOffset, w.samples.byteLength)
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVEfmt ', 8, 'latin1')
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(w.rate, 24)
  head.writeUInt32LE(w.rate * 2, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36, 'latin1')
  head.writeUInt32LE(data.length, 40)
  writeFileSync(path, Buffer.concat([head, data]), { mode: 0o600 })
}

/** The quiet at both ends cut down to the same pause whatever voice made it. A piece that is all quiet is left as it is. */
export function cutEnds(w: Wav): Wav {
  const s = w.samples
  let a = 0
  while (a < s.length && Math.abs(s[a] as number) < QUIET) a++
  if (a === s.length) return w
  let z = s.length
  while (z > a && Math.abs(s[z - 1] as number) < QUIET) z--
  const from = Math.max(0, a - Math.round(KEEP_BEFORE_S * w.rate))
  const to = Math.min(s.length, z + Math.round(KEEP_AFTER_S * w.rate))
  return { rate: w.rate, samples: s.subarray(from, to) }
}

/** The pieces one after the other; null when they do not share a rate. */
export function joinWavs(ws: Wav[]): Wav | null {
  const first = ws[0]
  if (!first || ws.some((w) => w.rate !== first.rate)) return null
  const all = new Int16Array(ws.reduce((n, w) => n + w.samples.length, 0))
  let at = 0
  for (const w of ws) {
    all.set(w.samples, at)
    at += w.samples.length
  }
  return { rate: first.rate, samples: all }
}

/** How much to multiply by so the loudest sample of this speech reaches 0.89 of full scale, at most twice. */
export function levelFor(w: Wav): number {
  let peak = 0
  for (const v of w.samples) peak = Math.max(peak, Math.abs(v))
  return peak < 330 ? 1 : Math.min(2, (0.89 * 32768) / peak)
}

/** The same speech at another level (never past full scale). */
export function withLevel(w: Wav, gain: number): Wav {
  if (gain === 1) return w
  const out = new Int16Array(w.samples.length)
  for (let i = 0; i < out.length; i++)
    out[i] = Math.max(-32768, Math.min(32767, Math.round((w.samples[i] as number) * gain)))
  return { rate: w.rate, samples: out }
}
