// Real MPEG-1 layer III frames for the read-aloud tests (no encoder needed): 44.1 kHz, 128 kb/s, stereo, no CRC, so every
// frame is 417 bytes and plays 1152 samples (about 26.1 ms). The bytes after each header carry `payload`, so a test can read
// back what a joined file holds and in which order.
export const MP3_FRAME_BYTES = 417
export const MP3_FRAME_MS = (1152 * 1000) / 44100
const HEADER = [0xff, 0xfb, 0x90, 0x00]
const BODY = MP3_FRAME_BYTES - HEADER.length

/** `payload` spread over as many frames as it needs (at least `frames`), after an optional ID3v2 tag and Xing header frame. */
export function mp3(payload: Buffer | string, o: { frames?: number; id3?: boolean; xing?: boolean } = {}): Buffer {
  const data = Buffer.from(payload)
  const n = Math.max(o.frames ?? 1, Math.ceil(data.length / BODY))
  const out: Buffer[] = []
  if (o.id3) out.push(Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 2, 0xaa, 0xbb]))
  if (o.xing) {
    const x = Buffer.alloc(MP3_FRAME_BYTES)
    Buffer.from(HEADER).copy(x)
    x.write('Xing', 4 + 32, 'latin1')
    out.push(x)
  }
  for (let i = 0; i < n; i++) {
    const f = Buffer.alloc(MP3_FRAME_BYTES)
    Buffer.from(HEADER).copy(f)
    if (i * BODY < data.length) data.copy(f, HEADER.length, i * BODY, Math.min(data.length, (i + 1) * BODY))
    out.push(f)
  }
  return Buffer.concat(out)
}

/** What a stream made by `mp3` carries, frames in order (the tag and a Xing frame are skipped). */
export function mp3Payload(b: Buffer): string {
  let off = b.toString('latin1', 0, 3) === 'ID3' ? 12 : 0
  const parts: Buffer[] = []
  for (; off + MP3_FRAME_BYTES <= b.length; off += MP3_FRAME_BYTES) {
    if (b.toString('latin1', off + 36, off + 40) === 'Xing') continue
    parts.push(b.subarray(off + HEADER.length, off + MP3_FRAME_BYTES))
  }
  return Buffer.concat(parts).toString('utf8').replace(/\0+/g, '')
}
