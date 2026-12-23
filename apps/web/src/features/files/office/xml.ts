// The XML side of a Word, Excel or PowerPoint file: a part as a document, its links to other parts, and small lookups. Names are
// matched without their prefix, because Office has two sets of namespaces and other apps pick their own prefixes.
import { OFFICE_TEXT, OfficeError, type Zip } from './zip.ts'

export function parseXml(text: string): Element {
  // Office never writes a DOCTYPE; one is how a small file asks a parser to repeat text until it stalls
  if (/<!DOCTYPE/i.test(text)) throw new OfficeError(OFFICE_TEXT.damaged)
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (!doc.documentElement || doc.getElementsByTagName('parsererror').length > 0)
    throw new OfficeError(OFFICE_TEXT.damaged)
  return doc.documentElement
}

export function decodeXml(bytes: Uint8Array): string {
  const [a, b] = bytes
  const utf16 = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : null
  return new TextDecoder(utf16 ?? 'utf-8').decode(bytes)
}

export const readXml = async (zip: Zip, name: string): Promise<Element> =>
  parseXml(decodeXml((await zip.read(name)).bytes))

export function* kids(el: Element | null | undefined, name?: string): Generator<Element> {
  for (let c = el?.firstElementChild ?? null; c; c = c.nextElementSibling)
    if (name === undefined || c.localName === name) yield c
}

/** The first child reached by following `names` down, or null. */
export function at(el: Element | null | undefined, ...names: string[]): Element | null {
  let here = el ?? null
  for (const n of names) here = kids(here, n).next().value ?? null
  return here
}

/** An attribute by its plain name; `rel` picks the one that names another part (`r:id`, not `id`). */
export function attr(el: Element | null | undefined, name: string, rel = false): string | null {
  for (const a of el?.attributes ?? [])
    if (a.localName === name && (!rel || a.namespaceURI?.endsWith('/relationships'))) return a.value
  return null
}

const OFF = new Set(['0', 'false', 'off', 'none'])
/** True for a setting that is written and not switched off. */
export const isSet = (v: string | null): boolean => v !== null && !OFF.has(v)
/** An on/off property (`<w:b/>`, `<w:b w:val="0"/>`). */
export const isOn = (el: Element | null): boolean => el !== null && isSet(attr(el, 'val') ?? '1')

/** A whole number from the file between `min` and `max`, or `other` for anything else. */
export const whole = (v: string | null, min: number, max: number, other: number): number => {
  const n = v === null ? Number.NaN : Number(v)
  return Number.isInteger(n) && n >= min && n <= max ? n : other
}

export type Rels = Map<string, { type: string; target: string }>

/** The parts that `part` links to. A link to anything outside the file is left out, so nothing is ever fetched for a preview. */
export async function relsOf(zip: Zip, part: string): Promise<Rels> {
  const cut = part.lastIndexOf('/') + 1
  const dir = part.slice(0, cut)
  const name = `${dir}_rels/${part.slice(cut)}.rels`
  const out: Rels = new Map()
  if (!zip.has(name)) return out
  for (const r of kids(await readXml(zip, name), 'Relationship')) {
    const target = attr(r, 'Target') ?? ''
    if (attr(r, 'TargetMode') === 'External') continue
    const path: string[] = []
    for (const p of (target.startsWith('/') ? target : dir + target).split('/'))
      if (p === '..') path.pop()
      else if (p !== '' && p !== '.') path.push(p)
    const type = attr(r, 'Type') ?? ''
    out.set(attr(r, 'Id') ?? '', { type: type.slice(type.lastIndexOf('/') + 1), target: path.join('/') })
  }
  return out
}

export const partOfType = (rels: Rels, type: string): string | undefined =>
  [...rels.values()].find((r) => r.type === type)?.target
