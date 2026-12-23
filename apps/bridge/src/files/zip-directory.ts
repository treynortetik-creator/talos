// Ported from t3code packages/client-runtime/src/zip/zipDirectory.ts, commit 6e864a17b24898fb91aee5dcb0ef145659c26111, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Also from there: the name decoding of zip/boundedZip.ts and the date rule of apps/web/src/components/files/binaryPreview.worker.ts.
//
// What is inside a ZIP, from its directory alone: the list of names, sizes and dates kept at the end of the file. T3 loads the
// whole ZIP in the browser; here only the end of the file and that list are read, so a ZIP of any size opens and nothing in it
// is unpacked. The caller holds the fenced handle (service.ts) and passes `readAt`.
import { FILES_ZIP_DIRECTORY_MAX, type FilesZipEntryT, filesZipPath } from '@talos-app/protocol'

/** Why there is no list: too large a list, names hidden behind a password, or not a ZIP this can read (damaged, cut off). */
export type ZipProblem = 'zipTooBig' | 'zipLocked' | 'zipUnreadable'
export class ZipError extends Error {
  readonly problem: ZipProblem
  constructor(problem: ZipProblem) {
    super(problem)
    this.problem = problem
  }
}
const fail = (problem: ZipProblem): never => {
  throw new ZipError(problem)
}

const CP437_HIGH_BYTES =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Many archivers write UTF-8 without saying so; CP437 (the ZIP spec's default) is the fallback. */
function decodeFileName(raw: Buffer): string {
  try {
    return utf8.decode(raw)
  } catch {
    return Array.from(raw, (byte) => (byte < 128 ? String.fromCharCode(byte) : CP437_HIGH_BYTES[byte - 128])).join('')
  }
}

/** ZIP times are wall-clock with no zone, so no "Z"; an unset or impossible one is null. */
function modifiedOf(time: number, date: number): string | null {
  const d = new Date(0)
  const month = ((date >> 5) & 15) - 1
  const day = date & 31
  d.setUTCFullYear((date >> 9) + 1980, month, day)
  d.setUTCHours(time >> 11, (time >> 5) & 63, (time & 31) * 2)
  return d.getUTCMonth() === month && d.getUTCDate() === day ? d.toISOString().slice(0, 19) : null
}

/** The uncompressed size: past 4 GB it is in the ZIP64 field (id 1), where it comes first. */
function sizeOf(dir: Buffer, offset: number, extraAt: number, extraEnd: number): number {
  const size = dir.readUInt32LE(offset + 24)
  if (size !== 0xffffffff) return size
  for (let at = extraAt; at + 4 <= extraEnd; at += 4 + dir.readUInt16LE(at + 2))
    if (dir.readUInt16LE(at) === 1 && dir.readUInt16LE(at + 2) >= 8 && at + 12 <= extraEnd)
      return Math.min(Number(dir.readBigUInt64LE(at + 4)), Number.MAX_SAFE_INTEGER)
  return size
}

/** The most the end records take: the end record with its longest comment, and the ZIP64 record and locator before it. */
const TAIL_MAX = 65557 + 76

/** Where the directory is: its start and size in the file. */
function findDirectory(tail: Buffer, base: number): { start: number; size: number } {
  for (let offset = tail.length - 22; offset >= Math.max(0, tail.length - 65557); offset--) {
    if (tail.readUInt32LE(offset) !== 0x06054b50) continue
    if (offset + 22 + tail.readUInt16LE(offset + 20) !== tail.length) return fail('zipUnreadable')
    let size = tail.readUInt32LE(offset + 12)
    let start = tail.readUInt32LE(offset + 16)
    let end = base + offset
    if (
      [4, 6, 8, 10].some((field) => tail.readUInt16LE(offset + field) === 0xffff) ||
      size === 0xffffffff ||
      start === 0xffffffff
    ) {
      const locator = offset - 20
      const record = locator - 56
      if (
        record < 0 ||
        tail.readUInt32LE(locator) !== 0x07064b50 ||
        tail.readUInt32LE(record) !== 0x06064b50 ||
        tail.readBigUInt64LE(record + 4) !== 44n ||
        tail.readBigUInt64LE(locator + 8) !== BigInt(base + record)
      )
        return fail('zipUnreadable')
      const size64 = tail.readBigUInt64LE(record + 40)
      const start64 = tail.readBigUInt64LE(record + 48)
      if (start64 + size64 !== BigInt(base + record)) return fail('zipUnreadable')
      size = Number(size64)
      start = Number(start64)
      end = base + record
    }
    if (start > end - size) return fail('zipUnreadable')
    if (size > FILES_ZIP_DIRECTORY_MAX) return fail('zipTooBig')
    return { start: end - size, size }
  }
  return fail('zipUnreadable')
}

/**
 * The files and folders in a ZIP, in its own order. Hidden names are left out, as in a folder's listing; `odd` counts names
 * that can't be shown (too long, control characters, a path that climbs out). Throws ZipError when the list can't be read.
 */
export async function listZip(
  fileSize: number,
  readAt: (pos: number, len: number) => Promise<Buffer>,
): Promise<{ entries: FilesZipEntryT[]; odd: number }> {
  const base = Math.max(0, fileSize - TAIL_MAX)
  const tail = await readAt(base, fileSize - base)
  if (tail.length !== fileSize - base) return fail('zipUnreadable')
  const { start, size } = findDirectory(tail, base)
  const dir = await readAt(start, size)
  if (dir.length !== size) return fail('zipUnreadable')
  const entries: FilesZipEntryT[] = []
  let odd = 0
  for (let offset = 0; offset < size; ) {
    if (offset + 46 > size || dir.readUInt32LE(offset) !== 0x02014b50) return fail('zipUnreadable')
    // bit 13: the names themselves are masked (a strongly encrypted directory); bit 0, a password on a file, leaves them plain
    if ((dir.readUInt16LE(offset + 8) & 0x2000) !== 0) return fail('zipLocked')
    const nameEnd = offset + 46 + dir.readUInt16LE(offset + 28)
    const extraEnd = nameEnd + dir.readUInt16LE(offset + 30)
    const next = extraEnd + dir.readUInt16LE(offset + 32)
    if (next > size) return fail('zipUnreadable')
    const name = decodeFileName(dir.subarray(offset + 46, nameEnd))
    // "./a//b" is a/b; the folder's own "./" is no entry
    const path = name
      .split('/')
      .filter((segment) => segment !== '' && segment !== '.')
      .join('/')
    const shown = filesZipPath(path)
    if (shown === 'ok')
      entries.push({
        path,
        dir: name.endsWith('/'),
        size: sizeOf(dir, offset, nameEnd, extraEnd),
        modified: modifiedOf(dir.readUInt16LE(offset + 12), dir.readUInt16LE(offset + 14)),
      })
    else if (shown === 'odd' && path !== '') odd++
    offset = next
  }
  return { entries, odd }
}
