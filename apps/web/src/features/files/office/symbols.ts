// A character Word stores as a place in a symbol font (`<w:sym w:font="Symbol" w:char="F0B1"/>`) as the character it looks like.
// The page does not have those fonts, so one that is not known here shows as UNKNOWN: a visible mark, never a gap in a sentence.

const UNKNOWN = '\ufffd'

/** The Symbol font from 0x20 and from 0xA0, in order (Adobe's own table). A space stands for a place with no character. */
const SYMBOL_LOW = ' !∀#∃%&∋()∗+,−./0123456789:;<=>?≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_‾αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼'
const SYMBOL_HIGH = '€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓°±″≥×∝∂•÷≠≡≈…⏐⎯↵ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊〈®©™∑⎛⎜⎝⎡⎢⎣⎧⎨⎩⎪ 〉∫⌠⎮⌡⎞⎟⎠⎤⎥⎦⎫⎬⎭'

/** The ticks, boxes, bullets and arrows people use from the Wingdings fonts. */
const WINGDINGS: Record<number, string> = {
  40: '☎',
  42: '✉',
  69: '☜',
  70: '☞',
  74: '☺',
  76: '☹',
  108: '●',
  110: '■',
  111: '□',
  113: '❑',
  114: '❒',
  117: '◆',
  118: '❖',
  159: '•',
  161: '○',
  167: '▪',
  168: '◻',
  216: '➢',
  223: '←',
  224: '→',
  225: '↑',
  226: '↓',
  232: '➔',
  240: '⇨',
  251: '✗',
  252: '✔',
  253: '☒',
  254: '☑',
}
const WINGDINGS_2: Record<number, string> = { 79: '✗', 80: '✓', 81: '☒', 82: '☑', 83: '☒', 163: '☐' }

const inSymbol = (c: number): string | undefined =>
  c === 0x20 ? ' ' : (c < 0xa0 ? SYMBOL_LOW[c - 0x20] : SYMBOL_HIGH[c - 0xa0])?.trim()

const FONTS: Record<string, (c: number) => string | undefined> = {
  symbol: inSymbol,
  wingdings: (c) => WINGDINGS[c],
  'wingdings 2': (c) => WINGDINGS_2[c],
}

export function symbolText(font: string | null, char: string | null): string {
  if (!/^[0-9a-f]{1,6}$/i.test(char ?? '')) return UNKNOWN
  const code = Number.parseInt(char as string, 16)
  const name = (font ?? '').trim().toLowerCase()
  // Word writes a symbol font's places as F020 to F0FF, or plainly as 20 to FF
  const place = code >= 0xf020 && code <= 0xf0ff ? code - 0xf000 : code
  if (place <= 0xff && (place !== code || name in FONTS || /^w(eb|ing)dings/.test(name)))
    return FONTS[name]?.(place) || UNKNOWN
  // an ordinary character; not a control, half of a pair, or a font's private one
  if (code > 0x10ffff) return UNKNOWN
  const text = String.fromCodePoint(code)
  return /[\p{Cc}\p{Cs}\p{Co}\p{Cn}]/u.test(text) ? UNKNOWN : text
}
