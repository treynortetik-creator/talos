// A tiny real JPEG made in code (no binary fixture): grayscale, baseline, one 8x8 block at a time, each block a flat grey that
// `shade(bx, by)` picks (0..255). Width and height are rounded up to whole blocks. Each block carries only its DC value, so the
// file is a few hundred bytes. The fake browser (fakeBrowser.ts) draws its pages with it; a browser decodes it like any other.

const be16 = (n: number) => [(n >> 8) & 255, n & 255]

export function makeJpeg(width: number, height: number, shade: (bx: number, by: number) => number): Uint8Array {
  const bw = Math.ceil(width / 8)
  const bh = Math.ceil(height / 8)
  const out: number[] = [0xff, 0xd8]
  // quantisation: every step 8, so a block's coded DC is simply its grey minus 128
  out.push(0xff, 0xdb, ...be16(67), 0x00, ...new Array<number>(64).fill(8))
  out.push(0xff, 0xc0, ...be16(11), 8, ...be16(bh * 8), ...be16(bw * 8), 1, 1, 0x11, 0)
  // DC table: the categories 0..11, each a 4-bit code equal to the category
  out.push(
    0xff,
    0xc4,
    ...be16(31),
    0x00,
    0,
    0,
    0,
    12,
    ...new Array<number>(12).fill(0),
    ...Array.from({ length: 12 }, (_, i) => i),
  )
  // AC table: one symbol, end of block, the 1-bit code 0
  out.push(0xff, 0xc4, ...be16(20), 0x10, 1, ...new Array<number>(15).fill(0), 0x00)
  out.push(0xff, 0xda, ...be16(8), 1, 1, 0x00, 0, 63, 0)
  let acc = 0
  let nbits = 0
  const put = (value: number, bits: number) => {
    for (let i = bits - 1; i >= 0; i--) {
      acc = (acc << 1) | ((value >> i) & 1)
      if (++nbits === 8) {
        out.push(acc)
        if (acc === 0xff) out.push(0)
        acc = 0
        nbits = 0
      }
    }
  }
  let prev = 0
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const dc = Math.max(-128, Math.min(127, Math.round(shade(bx, by)) - 128))
      const diff = dc - prev
      prev = dc
      const size = diff === 0 ? 0 : Math.floor(Math.log2(Math.abs(diff))) + 1
      put(size, 4)
      if (size > 0) put(diff < 0 ? diff + (1 << size) - 1 : diff, size)
      put(0, 1) // end of block
    }
  }
  if (nbits > 0) put((1 << (8 - nbits)) - 1, 8 - nbits)
  out.push(0xff, 0xd9)
  return Uint8Array.from(out)
}
