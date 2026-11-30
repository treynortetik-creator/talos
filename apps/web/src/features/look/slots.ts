// Which panel of the jar a thread lives on. A pure function of the thread id, so a thread always turns to the same place:
// FNV-1a over the id's UTF-8 bytes, modulo 12 (three bands, four angles each; the same 12 as the jar's slots.json:
// lower-1..4, main-1..4, upper-1..4). The angles keep clear of the two handles, which sit at 0 and 180 degrees.

export const BAND_COUNT = 3
export const ANGLES_PER_BAND = 4
export const SLOT_COUNT = BAND_COUNT * ANGLES_PER_BAND
/** Where the jar's handles are, in degrees around its axis. */
export const HANDLE_ANGLES_DEG: readonly number[] = [0, 180]
/** The panel angles of one band, in degrees around the axis: the middle of each quarter, away from the handles. */
export const SLOT_ANGLES_DEG: readonly number[] = [45, 135, 225, 315]

export const BAND_NAMES = ['lower', 'main', 'upper'] as const

export interface Slot {
  /** 0..11 */
  index: number
  /** the jar's own name for it: lower-1 ... upper-4 */
  id: string
  /** 0 is the lowest band */
  band: number
  /** which of the four angles in the band */
  angleIndex: number
  angleDeg: number
}

/** FNV-1a, 32 bit, over UTF-8 bytes. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (const byte of new TextEncoder().encode(text)) {
    h ^= byte
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

export function slotAt(index: number): Slot {
  const i = ((index % SLOT_COUNT) + SLOT_COUNT) % SLOT_COUNT
  const angleIndex = i % ANGLES_PER_BAND
  const band = Math.floor(i / ANGLES_PER_BAND)
  return {
    index: i,
    id: `${BAND_NAMES[band]}-${angleIndex + 1}`,
    band,
    angleIndex,
    angleDeg: SLOT_ANGLES_DEG[angleIndex] as number,
  }
}

export function slotFor(threadId: string): Slot {
  return slotAt(fnv1a(threadId) % SLOT_COUNT)
}

/** The smallest angle between two directions around the axis, in degrees (0..180). */
export function angleBetweenDeg(a: number, b: number): number {
  const d = Math.abs(((((a - b) % 360) + 540) % 360) - 180)
  return d
}

/** True when a panel centred at `angleDeg` and `halfWidthDeg` wide on each side would overlap a handle. */
export function underHandle(angleDeg: number, halfWidthDeg: number): boolean {
  return HANDLE_ANGLES_DEG.some((h) => angleBetweenDeg(angleDeg, h) < halfWidthDeg)
}
