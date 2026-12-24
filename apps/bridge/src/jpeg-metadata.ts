// Takes what a camera writes beside a picture (place, time, device, preview) out of a JPEG. The picture data is not touched. Which
// way up it goes is such an entry too, so that one is written back alone.

/** The Exif orientation (1 to 8) of an APP1 segment's body; 1, upright, when it names none. */
function orientationOf(exif: Buffer): number {
  const t = exif.subarray(6) // after "Exif\0\0"
  const le = t.toString('latin1', 0, 2) === 'II'
  const u16 = (at: number) => (le ? t.readUInt16LE(at) : t.readUInt16BE(at))
  const dir = le ? t.readUInt32LE(4) : t.readUInt32BE(4)
  for (let i = 0; i < u16(dir); i++) {
    const entry = dir + 2 + i * 12
    if (u16(entry) !== 0x0112) continue
    const v = u16(entry + 8)
    return v >= 1 && v <= 8 ? v : 1
  }
  return 1
}

/** An Exif segment with one entry, the orientation `v`. */
const orientationSegment = (v: number): Buffer =>
  Buffer.from(`ffe100224578696600004d4d002a0000000800010112000300000001000${v}000000000000`, 'hex')

/** The same picture with its colour profile and orientation only. Null when `jpeg` does not read as a JPEG. */
export function withoutCameraData(jpeg: Buffer): Buffer | null {
  try {
    if (jpeg.readUInt16BE(0) !== 0xffd8) return null
    const kept: Buffer[] = []
    let orientation = 1
    for (let at = 2; ; ) {
      if (jpeg[at] !== 0xff) return null
      const marker = jpeg[at + 1] ?? 0
      const end = at + 2 + jpeg.readUInt16BE(at + 2)
      if (end > jpeg.length) return null
      const body = jpeg.subarray(at + 4, end)
      const is = (name: string) => body.toString('latin1', 0, name.length) === name
      if (marker === 0xe1 && is('Exif\0\0')) orientation = orientationOf(body)
      // APP0 to APP15 and comments go, except JFIF, the colour profile and Adobe's colour note
      const extra = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe
      if (!extra || marker === 0xe0 || marker === 0xee || (marker === 0xe2 && is('ICC_PROFILE\0')))
        kept.push(jpeg.subarray(at, end))
      at = end
      if (marker !== 0xda) continue
      // the picture itself, up to its end mark: another picture may follow it, with camera data of its own
      const stop = jpeg.indexOf(Buffer.from([0xff, 0xd9]), at)
      if (stop < 0) return null
      kept.push(jpeg.subarray(at, stop + 2))
      return Buffer.concat([jpeg.subarray(0, 2), orientationSegment(orientation), ...kept])
    }
  } catch {
    return null // cut off
  }
}
