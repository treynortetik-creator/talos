// Opens the bytes of a Word, Excel or PowerPoint file for the preview. The kind comes from what is inside, not from the name. A
// sheet, a slide or a picture is read when it is shown, so a big file opens as fast as its first page.
import { type Page, readSlide, readWord } from './pages.ts'
import { readWorkbook, type Sheet } from './sheet.ts'
import { at, attr, decodeXml, kids, partOfType, readXml, relsOf } from './xml.ts'
import { OFFICE_TEXT, OfficeError, openZip, type Zip } from './zip.ts'

export type OfficeDocument = {
  /** A picture inside the file as an image to show, or null for a kind browsers cannot draw. */
  picture(part: string): Promise<Blob | null>
  // `hidden`: how many sheets or slides the original hides. They are left out here too, and the app says how many.
} & (
  | { kind: 'word'; page: Page }
  | { kind: 'sheets'; names: string[]; hidden: number; sheet(i: number): Promise<Sheet> }
  | { kind: 'slides'; count: number; hidden: number; slide(i: number): Promise<Page> }
)

const PICTURES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

/** Whether PowerPoint hides a slide. Only the top of the slide is unpacked, where its first tag says so; one that cannot be read
 *  stays, and says why when it is opened. */
async function isHidden(zip: Zip, part: string): Promise<boolean> {
  try {
    const top = decodeXml((await zip.read(part, 4096)).bytes)
    return /\sshow\s*=\s*["'](0|false)["']/.test(/<(?:[\w.-]+:)?sld\s[^>]*>/.exec(top)?.[0] ?? '')
  } catch {
    return false
  }
}

export async function openOffice(bytes: Uint8Array<ArrayBuffer>): Promise<OfficeDocument> {
  const zip = openZip(bytes)
  const main = partOfType(await relsOf(zip, ''), 'officeDocument')
  if (!main) throw new OfficeError(OFFICE_TEXT.damaged)
  const root = await readXml(zip, main)
  const rels = await relsOf(zip, main)

  const seen = new Map<string, Promise<Blob | null>>()
  const load = async (part: string) => {
    const type = PICTURES[part.slice(part.lastIndexOf('.') + 1).toLowerCase()]
    return type && zip.has(part) ? new Blob([(await zip.read(part)).bytes], { type }) : null
  }
  const picture = (part: string) => {
    const p = seen.get(part) ?? load(part)
    seen.set(part, p)
    return p
  }

  if (root.localName === 'document') return { kind: 'word', page: await readWord(zip, root, rels), picture }
  if (root.localName === 'workbook') return { kind: 'sheets', ...(await readWorkbook(zip, root, rels)), picture }
  if (root.localName !== 'presentation') throw new OfficeError(OFFICE_TEXT.damaged)
  const slides: string[] = []
  let hidden = 0
  for (const s of kids(at(root, 'sldIdLst'), 'sldId')) {
    const target = rels.get(attr(s, 'id', true) ?? '')?.target
    if (target && (await isHidden(zip, target))) hidden++
    else if (target) slides.push(target)
  }
  return {
    kind: 'slides',
    count: slides.length,
    hidden,
    slide: async (i) => {
      const part = slides[i] ?? ''
      return readSlide(await readXml(zip, part), await relsOf(zip, part))
    },
    picture,
  }
}
