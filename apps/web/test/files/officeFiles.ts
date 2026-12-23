// Small Word, Excel and PowerPoint files built in memory: a zip writer and the parts each kind needs.
import { deflateRawSync } from 'node:zlib'

export type Parts = Record<string, string | Uint8Array>

export function zip(parts: Parts): Uint8Array<ArrayBuffer> {
  const files: Buffer[] = []
  const directory: Buffer[] = []
  let at = 0
  for (const [path, body] of Object.entries(parts)) {
    const name = Buffer.from(path)
    const raw = Buffer.from(body as string)
    const packed = deflateRawSync(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(packed.length, 20)
    entry.writeUInt32LE(raw.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(at, 42)
    files.push(local, name, packed)
    directory.push(entry, name)
    at += 30 + name.length + packed.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(parts).length, 10)
  end.writeUInt32LE(at, 16)
  return new Uint8Array(Buffer.concat([...files, ...directory, end]))
}

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
export const rels = (list: Record<string, [type: string, target: string]>) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Object.entries(list)
    .map(([id, [type, target]]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`)
    .join('')}</Relationships>`

const W = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}" xmlns:a="a" xmlns:wp="wp" xmlns:mc="mc"`
export const word = (body: string, more: Parts = {}): Parts => ({
  '_rels/.rels': rels({ rId1: ['officeDocument', 'word/document.xml'] }),
  'word/_rels/document.xml.rels': rels({
    rId1: ['styles', 'styles.xml'],
    rId2: ['numbering', 'numbering.xml'],
    rId3: ['image', 'media/image1.png'],
  }),
  'word/styles.xml': `<w:styles ${W}><w:style w:styleId="Kop1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style></w:styles>`,
  'word/numbering.xml': `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`,
  'word/media/image1.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  'word/document.xml': `<w:document ${W}><w:body>${body}</w:body></w:document>`,
  ...more,
})
/** A numbering part of a Word document, for `word`'s second argument. */
export const numbering = (body: string): Parts => ({
  'word/numbering.xml': `<w:numbering ${W}>${body}</w:numbering>`,
})
export const para = (text: string, pPr = '') => `<w:p><w:pPr>${pPr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`

const S = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"`
/** A workbook with one part per `[name, rows, state, before]`, `before` being what stands before the rows; cell style 1 is a date, 2 a percentage. */
export const workbook = (
  sheets: Array<[name: string, rows: string, state?: string, before?: string]>,
  shared: string[] = [],
): Parts => ({
  '_rels/.rels': rels({ rId1: ['officeDocument', '/xl/workbook.xml'] }),
  'xl/_rels/workbook.xml.rels': rels({
    s: ['sharedStrings', 'sharedStrings.xml'],
    t: ['styles', 'styles.xml'],
    ...Object.fromEntries(sheets.map((_, i) => [`r${i}`, ['worksheet', `worksheets/sheet${i}.xml`]] as const)),
  } as Record<string, [string, string]>),
  'xl/workbook.xml': `<workbook ${S}><sheets>${sheets
    .map(
      ([name, , state], i) => `<sheet name="${name}" sheetId="${i + 1}" state="${state ?? 'visible'}" r:id="r${i}"/>`,
    )
    .join('')}</sheets></workbook>`,
  'xl/sharedStrings.xml': `<sst ${S}>${shared.map((t) => `<si><t>${t}</t></si>`).join('')}</sst>`,
  'xl/styles.xml': `<styleSheet ${S}><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="9"/></cellXfs></styleSheet>`,
  ...Object.fromEntries(
    sheets.map(([, rows, , before = ''], i) => [
      `xl/worksheets/sheet${i}.xml`,
      `<worksheet ${S}>${before}<sheetData>${rows}</sheetData></worksheet>`,
    ]),
  ),
})

const P = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="a" xmlns:r="${REL}"`
export const deck = (slides: string[]): Parts => ({
  '_rels/.rels': rels({ rId1: ['officeDocument', 'ppt/presentation.xml'] }),
  'ppt/_rels/presentation.xml.rels': rels(
    Object.fromEntries(slides.map((_, i) => [`r${i}`, ['slide', `slides/slide${i}.xml`] as [string, string]])),
  ),
  'ppt/presentation.xml': `<p:presentation ${P}><p:sldIdLst>${slides
    .map((_, i) => `<p:sldId id="${256 + i}" r:id="r${i}"/>`)
    .join('')}</p:sldIdLst></p:presentation>`,
  ...Object.fromEntries(
    slides.map((shapes, i) => [
      `ppt/slides/slide${i}.xml`,
      `<p:sld ${P}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`,
    ]),
  ),
})
export const shape = (text: string, ph = '') =>
  `<p:sp><p:nvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`
/** A frame on a slide: a chart, a diagram or a file, by the address that names its kind. */
export const frame = (uri: string, inside: string, alt: string) =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr descr="${alt}"/></p:nvGraphicFramePr><a:graphic><a:graphicData uri="${uri}">${inside}</a:graphicData></a:graphic></p:graphicFrame>`
/** One text box of `[text, bullet, level]` paragraphs; `styles` is the box's own list style. */
export const slideText = (paras: Array<[text: string, bullet?: string, level?: number]>, ph = '', styles = '') =>
  `<p:sp><p:nvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:txBody><a:lstStyle>${styles}</a:lstStyle>${paras
    .map(
      ([text, bullet = '', level = 0]) =>
        `<a:p><a:pPr lvl="${level}">${bullet}</a:pPr>${text && `<a:r><a:t>${text}</a:t></a:r>`}</a:p>`,
    )
    .join('')}</p:txBody></p:sp>`
