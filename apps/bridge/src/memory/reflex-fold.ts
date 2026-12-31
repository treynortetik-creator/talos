// Same keys as kit/hooks/_talos_names.py. Fold Latin accents only, preserving letters and vowel marks in other scripts.
export function norm(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/([A-Za-z])[\u0300-\u036f]+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/'s(?![\p{L}\p{N}_])/gu, '')
    .replace(/[\ufe00-\ufe0f]|\u20e3/gu, '') // what makes an emoji of a sign: a mark, but no letter's
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
}

/** A name in a script with no capital letters can still be an exact title. */
export const uncased = (s: string) => /\p{L}/u.test(s) && s.toLowerCase() === s.toUpperCase()
