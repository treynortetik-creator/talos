// File names as bytes, kept exactly (#2111 review). A name on disk is bytes, not always valid UTF-8 (a Latin-1 name made by
// another tool, common on ext4). Decoding git's output as text would turn each bad byte into U+FFFD, and a path built from
// that finds no file. So a name is held in a string in a reversible form: valid UTF-8 is the text itself, and each byte that
// is not part of a valid sequence becomes one private-use character, U+10FF00 + the byte. A real character of that range in
// a name is escaped byte by byte too, so no string holds one by itself: the two forms never clash. The string is ordinary
// well-formed text, so it works as a Map key, a Set member, a path part (path.join) and in JSON, where a stored name keeps
// its bytes and an old row (plain text) reads as before. Nothing that touches the disk or git uses the string itself: it
// goes through `fsPath` or `nameBytes`.

const BASE = 0x10ff00
const BAD = /[\u{10FF00}-\u{10FFFF}]/u
const BAD_ALL = new RegExp(BAD.source, 'gu')

/** True when `s` holds a byte that is not valid UTF-8 (or a real character of the escape range). */
export const hasBadBytes = (s: string): boolean => BAD.test(s)

const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** The text of `b`, each byte that is not valid UTF-8 kept as an escape (see above). */
export function bytesToName(b: Uint8Array): string {
  try {
    const whole = strict.decode(b)
    if (!BAD.test(whole)) return whole
  } catch {
    // fall through: decode piece by piece
  }
  let out = ''
  for (let i = 0; i < b.length; ) {
    const c = b[i] as number
    const n = c < 0x80 ? 1 : c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0
    if (n > 0 && i + n <= b.length) {
      try {
        const one = strict.decode(b.subarray(i, i + n))
        if (!BAD.test(one)) {
          out += one
          i += n
          continue
        }
      } catch {
        // not a valid sequence: this byte alone is escaped
      }
    }
    out += String.fromCodePoint(BASE + c)
    i++
  }
  return out
}

/** The exact bytes of a name made by bytesToName. */
export function nameBytes(s: string): Buffer {
  if (!hasBadBytes(s)) return Buffer.from(s, 'utf8')
  const parts: Buffer[] = []
  let at = 0
  for (const m of s.matchAll(BAD_ALL)) {
    const i = m.index as number
    parts.push(Buffer.from(s.slice(at, i), 'utf8'), Buffer.from([(m[0].codePointAt(0) as number) - BASE]))
    at = i + m[0].length
  }
  parts.push(Buffer.from(s.slice(at), 'utf8'))
  return Buffer.concat(parts)
}

/** What to hand a file system call: the string itself when it is plain text, the exact bytes when it is not. */
export const fsPath = (s: string): string | Buffer => (hasBadBytes(s) ? nameBytes(s) : s)

/** A name for people: each byte that is not valid UTF-8 as `\xE9`. */
export const showName = (s: string): string =>
  s.replace(BAD_ALL, (m) => `\\x${((m.codePointAt(0) as number) - BASE).toString(16).toUpperCase().padStart(2, '0')}`)
