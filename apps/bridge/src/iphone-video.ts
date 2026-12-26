// Whether an iPhone can play a video an agent is about to send, read from the file's own headers: a few small reads whatever
// its size, no tool and no decoding. Only what an iPhone is known to refuse counts; a file that cannot be judged is fine.
import { closeSync, constants, readSync } from 'node:fs'
import { say } from './owner-words.ts'
import { openResolvedNoFollow } from './safe-open.ts'

/** `why` for the agent, and the command that makes a copy an iPhone plays. */
export type VideoProblem = { why: string; fix: string }

type Box = { type: string; from: number; to: number }
const MAX_BOXES = 2000
/** What stands before the inner boxes of `stsd` (version, count) and of a picture entry in it (size, frame count, name). */
const STSD_HEAD = 8
const PICTURE_HEAD = 78
const H264_LEVEL_MAX = 52

const ENCODE = 'ffmpeg -i IN -c:v libx264 -pix_fmt yuv420p -fpsmax 60 -c:a aac -movflags +faststart OUT.mp4'
const RETAG = 'ffmpeg -i IN -c copy -tag:v hvc1 -movflags +faststart OUT.mp4'
// avconvert's H.264 presets hand such a stream through unchanged; this one encodes it anew
const ENCODE_ANY = say({
  mac: `${ENCODE} (without ffmpeg: avconvert -s IN -p PresetHEVCHighestQuality -o OUT.mp4)`,
  linux: ENCODE,
})

const H264_PROFILES: Record<number, string> = { 110: '10-bit', 122: '4:2:2', 244: '4:4:4' }
const PRORES = new Set(['apco', 'apcs', 'apcn', 'apch', 'ap4h', 'ap4x'])

function read(fd: number, at: number, n: number): Buffer {
  const b = Buffer.alloc(n)
  return b.subarray(0, readSync(fd, b, 0, n, at))
}

/** The boxes of an MP4 or QuickTime file between two places. */
function* boxes(fd: number, from: number, to: number): Generator<Box> {
  let at = from
  for (let n = 0; n < MAX_BOXES && at + 8 <= to; n++) {
    const h = read(fd, at, 16)
    if (h.length < 8) return
    const short = h.readUInt32BE(0)
    const head = short === 1 ? 16 : 8
    const size = short === 0 ? to - at : short === 1 && h.length === 16 ? Number(h.readBigUInt64BE(8)) : short
    if (size < head) return
    yield { type: h.toString('latin1', 4, 8), from: at + head, to: Math.min(at + size, to) }
    at += size
  }
}

function inner(fd: number, box: Box | undefined, type: string, skip = 0): Box | undefined {
  if (box) for (const b of boxes(fd, box.from + skip, box.to)) if (b.type === type) return b
  return undefined
}

function pictureProblem(fd: number, entry: Box): VideoProblem | null {
  const { type } = entry
  if (type === 'avc1' || type === 'avc3') {
    const c = inner(fd, entry, 'avcC', PICTURE_HEAD)
    const [, profile = 0, , level = 0] = c ? read(fd, c.from, 4) : []
    if (H264_PROFILES[profile]) return { why: `it is ${H264_PROFILES[profile]} H.264`, fix: ENCODE_ANY }
    if (level > H264_LEVEL_MAX)
      return { why: `it is H.264 marked level ${(level / 10).toFixed(1)}, and 5.2 is the most`, fix: ENCODE_ANY }
  }
  if (type === 'hvc1' || type === 'hev1') {
    const c = inner(fd, entry, 'hvcC', PICTURE_HEAD)
    if (c && ((read(fd, c.from, 17)[16] ?? 0) & 3) === 3) return { why: 'it is 4:4:4 HEVC', fix: ENCODE }
    if (type === 'hev1') return { why: 'it is HEVC tagged hev1 instead of hvc1', fix: RETAG }
  }
  if (PRORES.has(type)) return { why: 'it is ProRes', fix: ENCODE_ANY }
  if (type === 'vp08' || type === 'vp09' || type === 'av01') return { why: 'it is VP8, VP9 or AV1', fix: ENCODE }
  return null
}

/** Why an iPhone would refuse this video (`realPath` as `checkUploadable` answered it), or null. Never throws. */
export function iphoneVideoProblem(realPath: string, size: number): VideoProblem | null {
  let fd: number | undefined
  try {
    fd = openResolvedNoFollow(realPath, constants.O_NONBLOCK)
    const start = read(fd, 0, 64 * 1024)
    if (start.length >= 4 && start.readUInt32BE(0) === 0x1a45dfa3)
      return /V_(VP8|VP9|AV1)/.test(start.toString('latin1')) ? { why: 'it is WebM', fix: ENCODE } : null
    const moov = inner(fd, { type: '', from: 0, to: size }, 'moov')
    for (const trak of moov ? boxes(fd, moov.from, moov.to) : []) {
      if (trak.type !== 'trak') continue
      const stbl = inner(fd, inner(fd, inner(fd, trak, 'mdia'), 'minf'), 'stbl')
      const stsd = inner(fd, stbl, 'stsd')
      if (!stsd) continue
      for (const entry of boxes(fd, stsd.from + STSD_HEAD, stsd.to)) {
        const problem = pictureProblem(fd, entry)
        if (problem) return problem
      }
    }
  } catch {
    // not judged: it is sent as it is
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return null
}
