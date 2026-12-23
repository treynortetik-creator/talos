import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { OfficePreview, OFFICE_PREVIEW_TEXT as TEXT } from '../../src/features/files/OfficePreview.tsx'
import { OFFICE_TEXT, openZip } from '../../src/features/files/office/zip.ts'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { toFilesFile } from '../../src/lib/socketFiles.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { deck, type Parts, para, shape, word, workbook, zip } from './officeFiles.ts'

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:picture')
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => vi.unstubAllGlobals())

const serve = (body: Uint8Array<ArrayBuffer>, status = 200) => {
  const f = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'HEAD' ? new Response(null, { status }) : new Response(body, { status }),
  )
  vi.stubGlobal('fetch', f)
  return f
}
const open = (parts: Parts | Uint8Array<ArrayBuffer>, size = 4096) => {
  const f = serve(ArrayBuffer.isView(parts) ? (parts as Uint8Array<ArrayBuffer>) : zip(parts))
  render(<OfficePreview url="/media/x" name="file" size={size} />)
  return f
}

describe('the Files viewer', () => {
  it('opens a PowerPoint file from its row, and moves between slides', async () => {
    serve(zip(deck([shape('Autumn plan', '<p:ph type="title"/>'), shape('Second one')])))
    renderWith(<ThreadFilesScreen />, setup(), '/files?t=general')
    fireEvent.click(await screen.findByRole('treeitem', { name: 'reports' }))
    fireEvent.click(await screen.findByRole('treeitem', { name: 'deck.pptx' }))
    expect(await screen.findByRole('heading', { name: 'Autumn plan' })).toBeTruthy()
    expect(screen.getByText('Slide 1 of 2')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Previous slide' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(await screen.findByText('Second one')).toBeTruthy()
    expect(screen.queryByText('Autumn plan')).toBeNull()
  })
})

function Pane() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}
/** The pane over a folder holding one file, answered as `kind`. */
function openRow(name: string, over: Record<string, unknown>) {
  const c = setup()
  const files = {
    list: async (threadId: string, path: string) => ({
      threadId,
      root: '/home/alex/work',
      path,
      entries: [{ name, kind: 'file' as const, size: 900 }],
      more: 0,
    }),
    read: async () =>
      toFilesFile(
        { thread_id: 'general', path: name, size: 900, mtime: 'x', truncated: false, ...over },
        'general',
        name,
      ),
  }
  Object.defineProperty(c, 'files', { value: files, configurable: true })
  renderWith(<Pane />, c)
  return screen.findByRole('treeitem', { name })
}

describe('an Office file next to a ZIP, both being zip files inside', () => {
  it('a .zip opens as a list', async () => {
    const entries = [{ path: 'list.txt', dir: false, size: 2, modified: '2026-03-14T09:30:00' }]
    fireEvent.click(await openRow('a.zip', { kind: 'zip', entries, more: 0 }))
    const table = await screen.findByRole('table', { name: 'Files in this ZIP' })
    expect(within(table).getByText('list.txt')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'a.zip' })).toBeNull()
  })
})

describe('a Word document', () => {
  it('shows headings, lists, tables and pictures in order, and not what Word hides', async () => {
    const num = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'
    open(
      word(
        para('Report', '<w:pStyle w:val="Kop1"/>') +
          para('First', num) +
          para('Second', num) +
          para('Dot', '<w:pStyle w:val="ListBullet"/>') +
          '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Kept</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:rPr><w:vanish/></w:rPr><w:t>secret</w:t></w:r></w:p>' +
          `<w:tbl><w:tr><w:tc>${para('Cell A')}</w:tc><w:tc>${para('Cell B')}</w:tc></w:tr></w:tbl>` +
          '<w:p><w:r><w:drawing><wp:inline><wp:docPr descr="A chart of sales"/><a:blip r:embed="rId3"/></wp:inline></w:drawing></w:r></w:p>',
      ),
    )
    expect(await screen.findByRole('heading', { name: 'Report' })).toBeTruthy()
    expect(screen.getByText('First').closest('p')?.textContent).toBe('1.First')
    expect(screen.getByText('Second').closest('p')?.textContent).toBe('2.Second')
    expect(screen.getByText('Dot').closest('p')?.textContent).toBe('\u2022Dot')
    expect(screen.getByText('Kept').className).toContain('font-semibold')
    expect(document.body.textContent).not.toMatch(/gone|secret/)
    expect(screen.getAllByRole('cell').map((c) => c.textContent)).toEqual(['Cell A', 'Cell B'])
    expect((await screen.findByRole('img', { name: 'A chart of sales' })).getAttribute('src')).toBe('blob:picture')
  })
})

describe('what is hidden in the original', () => {
  const hidden = (parts: Parts, i: number, value = '0'): Parts => {
    const name = `ppt/slides/slide${i}.xml`
    return { ...parts, [name]: String(parts[name]).replace('<p:sld ', `<p:sld show="${value}" `) }
  }

  it.each(['0', 'false'])('a slide with show="%s" is left out, and the app says so', async (value) => {
    open(hidden(deck([shape('One'), shape('Two'), shape('Three')]), 1, value))
    expect(await screen.findByText('One')).toBeTruthy()
    expect(screen.getByText('Slide 1 of 2')).toBeTruthy()
    expect(screen.getByText(TEXT.hidden(1, 'slide'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(await screen.findByText('Three')).toBeTruthy()
  })

  const cells = (n: number, more = '') =>
    `<row r="${n}"${more}><c r="A${n}"><v>${n}1</v></c><c r="B${n}"><v>${n}2</v></c><c r="C${n}"><v>${n}3</v></c></row>`
  const grid = () =>
    screen.getAllByRole('row').map((r) => [...r.querySelectorAll('th, tbody td')].map((c) => c.textContent))

  it.each(['hidden="1"', 'hidden="true"', 'ht="0" customHeight="1"'])(
    'a row with %s is left out, the others keep their numbers, and the app says so',
    async (how) => {
      open(workbook([['S', cells(1) + cells(3, ` ${how}`) + cells(4)]]))
      await screen.findByRole('table')
      expect(grid()).toEqual([
        ['A', 'B', 'C'],
        ['1', '11', '12', '13'],
        ['2', '', '', ''],
        ['4', '41', '42', '43'],
      ])
      expect(document.body.textContent).toContain(TEXT.hiddenCells(true, false))
    },
  )
})

describe('an Excel workbook', () => {
  it('shows a sheet as Excel lays it out, with dates and percentages readable, and switches sheets', async () => {
    open(
      workbook(
        [
          [
            'Sales',
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="A3" s="1"><v>45292</v></c><c r="B3" s="2"><v>0.25</v></c><c r="C3"><v>0.30000000000000004</v></c><c r="D3"><f>SUM(C1:C2)</f></c></row>',
          ],
          ['Costs', '<row r="1"><c r="A1" t="inlineStr"><is><t>Rent</t></is></c></row>'],
          ['Private', '<row r="1"><c r="A1"><v>1</v></c></row>', 'hidden'],
        ],
        ['Day', 'Total'],
      ),
    )
    const table = within(await screen.findByRole('table'))
    expect(table.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['A', 'B', 'C', 'D'])
    const rows = table.getAllByRole('row').map((r) => [...r.querySelectorAll('td')].map((c) => c.textContent))
    expect(rows.slice(1)).toEqual([
      ['Day', '', 'Total', ''],
      ['', '', '', ''],
      ['2024-01-01', '25%', '0.3', '=SUM(C1:C2)'],
    ])
    expect(document.body.textContent).toContain(TEXT.formulas)
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Sales', 'Costs'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Sheet' }), { target: { value: '1' } })
    expect(await screen.findByText('Rent')).toBeTruthy()
  })
})

describe('what a file may unpack to', () => {
  const MB = 1024 * 1024
  const many = (n: number, size: number): Parts => {
    const body = new Uint8Array(size)
    return Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, body]))
  }

  it('is at most 100 MB in all, however many parts are read at once', async () => {
    const z = openZip(zip(many(12, 15 * MB)))
    const got = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => z.read(`p${i}`)))
    const out = got.reduce((n, r) => n + (r.status === 'fulfilled' ? r.value.bytes.length : 0), 0)
    expect(out).toBe(90 * MB) // six whole parts; the seventh would pass the cap
    for (const r of got) if (r.status === 'rejected') expect(r.reason.message).toBe(OFFICE_TEXT.tooBig)
  })
})

describe('a file that cannot be shown', () => {
  it.each<[string, Uint8Array<ArrayBuffer>, string]>([
    ['is not a zip', new TextEncoder().encode('<html>not a document</html>'), OFFICE_TEXT.damaged],
    ['is cut short', zip(word(para('x'))).slice(0, 200), OFFICE_TEXT.damaged],
    ['has broken XML', zip(word('<w:p>')), OFFICE_TEXT.damaged],
    [
      'declares its own entities',
      zip(word('', { 'word/document.xml': '<!DOCTYPE d [<!ENTITY a "aa">]><d>&a;</d>' })),
      OFFICE_TEXT.damaged,
    ],
    ['is another kind of zip', zip({ 'notes.txt': 'hello' }), OFFICE_TEXT.damaged],
    ['has a password', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0]), OFFICE_TEXT.locked],
    ['unpacks into far too much', zip(word(para(' '.repeat(17 * 1024 * 1024)))), OFFICE_TEXT.tooBig],
  ])('says why when it %s', async (_what, bytes, why) => {
    open(bytes)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(`${TEXT.none}${why} ${TEXT.onMac}`)
  })

  it('a large file waits for a press', async () => {
    const f = open(word(para('Hello')), 6 * 1024 * 1024)
    expect(screen.getByText(TEXT.large('6.0 MB'))).toBeTruthy()
    expect(f).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: TEXT.open }))
    await waitFor(() => expect(screen.getByText('Hello')).toBeTruthy())
  })
})
