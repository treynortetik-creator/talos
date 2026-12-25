import { FILES_WORDING } from '@talos-app/protocol'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FilesPane } from '../../src/features/files/FilesPane.tsx'
import { OfficePreview, OFFICE_PREVIEW_TEXT as TEXT } from '../../src/features/files/OfficePreview.tsx'
import { OFFICE_TEXT, openZip } from '../../src/features/files/office/zip.ts'
import { ThreadFilesScreen } from '../../src/features/files/ThreadFiles.tsx'
import { useFilesBrowser } from '../../src/features/files/useFilesBrowser.ts'
import { createSocketFiles, toFilesFile, toFilesListing, toFilesSentPage } from '../../src/lib/socketFiles.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { deck, type Parts, para, shape, word, workbook, zip } from './officeFiles.ts'

function Pane() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

function PaneFilesZip() {
  return <FilesPane b={useFilesBrowser('general')} layout="pane" />
}

// The Files pane's client side: an answer is checked against what was asked (the relay could write anything into it), a hidden
// or malformed name is dropped rather than shown, and the pane layout is kept per thread on this device.
describe('files client', () => {
  describe('socket files client', () => {
    it('drops hidden and malformed names, and refuses an answer for another thread or path', () => {
      const l = toFilesListing(
        {
          thread_id: 'general',
          root: '/Users/alex/talos-agent',
          path: 'docs',
          entries: [
            { name: 'plan.md', kind: 'file', size: 10 },
            { name: '.env', kind: 'file' },
            { name: 'node_modules', kind: 'dir' },
            { name: '../up', kind: 'file' },
            { name: 'odd', kind: 'socket' },
            { name: 'sub', kind: 'dir' },
          ],
          more: 2,
        },
        'general',
        'docs',
      )
      expect(l.entries).toEqual([
        { name: 'plan.md', kind: 'file', size: 10 },
        { name: 'sub', kind: 'dir' },
      ])
      expect(l.more).toBe(2)
      for (const [t, p] of [
        ['other', 'docs'],
        ['general', 'apps'],
      ] as const)
        expect(() => toFilesListing({ thread_id: t, path: p, entries: [] }, 'general', 'docs')).toThrow(
          FILES_WORDING.refused,
        )
    })

    it('a pdf keeps its media; a text kind never carries one', () => {
      const media = {
        media_id: 'md_x',
        kind: 'file',
        role: 'attachment',
        mime: 'application/pdf',
        name: 'a.pdf',
        size: 9,
      }
      const f = toFilesFile(
        { thread_id: 'general', path: 'a.pdf', kind: 'pdf', size: 9, mtime: 'x', truncated: false, media },
        'general',
        'a.pdf',
      )
      expect(f.kind).toBe('pdf')
      expect(f.media).toEqual(media)
      expect(f.nextOffset).toBeNull()
      const t = toFilesFile(
        { thread_id: 'general', path: 'a.md', kind: 'text', size: 1, mtime: 'x', text: 'a', truncated: false, media },
        'general',
        'a.md',
      )
      expect(t.media).toBeUndefined()
    })

    it('asks with the thread and path, for the matching answer type', async () => {
      const asked: Array<[Record<string, unknown>, string]> = []
      const c = createSocketFiles({
        ask: async (frame, answer) => {
          asked.push([frame, answer])
          return answer === 'files.listing'
            ? { thread_id: 'general', path: '', root: '/r', entries: [], more: 0 }
            : {
                thread_id: 'general',
                path: 'a.md',
                kind: 'text',
                size: 1,
                mtime: 'x',
                text: 'a',
                next_offset: null,
                truncated: false,
              }
        },
      })
      await c.list('general', '')
      await c.read('general', 'a.md', 5)
      expect(asked.map(([f, a]) => [f.type, f.thread_id, f.path, f.offset, a])).toEqual([
        ['files.list', 'general', '', undefined, 'files.listing'],
        ['files.read', 'general', 'a.md', 5, 'files.file'],
      ])
    })
  })

  describe('socket files client: put', () => {
    const media = {
      media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4AB',
      name: 'a.md',
      mime: 'text/markdown',
      size: 3,
      sha256: '0'.repeat(64),
      kind: 'file',
    } as never
    it('sends the folder, the name and the media as an attachment, and takes the name the Mac gave it', async () => {
      const asked: Array<Record<string, unknown>> = []
      const c = createSocketFiles({
        ask: async (f) => {
          asked.push(f)
          return { thread_id: 'general', dir: 'docs', name: 'a (2).md', size: 3 }
        },
      })
      expect(await (c.put as NonNullable<typeof c.put>)('general', 'docs', 'a.md', media)).toEqual({
        name: 'a (2).md',
        size: 3,
      })
      expect(asked[0]).toMatchObject({ type: 'files.put', thread_id: 'general', dir: 'docs', name: 'a.md' })
      expect(asked[0]).toMatchObject({ media: { role: 'attachment' } })
    })
    it('refuses an answer for another thread or folder, or a name that is not one plain name', async () => {
      for (const answer of [
        { thread_id: 'work', dir: 'docs', name: 'a.md', size: 3 },
        { thread_id: 'general', dir: '', name: 'a.md', size: 3 },
        { thread_id: 'general', dir: 'docs', name: '../a.md', size: 3 },
        { thread_id: 'general', dir: 'docs', name: '.env', size: 3 },
      ]) {
        const c = createSocketFiles({ ask: async () => answer })
        await expect((c.put as NonNullable<typeof c.put>)('general', 'docs', 'a.md', media)).rejects.toThrow(
          FILES_WORDING.refused,
        )
      }
    })
  })

  describe('toFilesSentPage: a list of sent files as the app takes it (the relay could write anything into it)', () => {
    const row = (over: Record<string, unknown> = {}) => ({
      message_id: 'm_01JBF3V7Q8K2M4N6P8R0S2T001',
      thread_id: 'general',
      author: 'agent',
      created_at: '2026-01-01T00:00:00.000Z',
      index: 0,
      file: {
        media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T001',
        kind: 'file',
        role: 'attachment',
        mime: 'text/markdown',
        name: 'plan.md',
        size: 7,
        sha256: 'a'.repeat(64),
      },
      removed: false,
      ...over,
    })
    const known = (id: string) => id === 'general'

    it('keeps rows the protocol allows under a thread this device lists; drops the rest', () => {
      const p = toFilesSentPage(
        {
          files: [row(), row({ thread_id: 'invented' }), row({ author: 'nobody' }), { nope: 1 }, null, 'x'],
          next_cursor: 'abc_123',
          days: 90,
        },
        known,
      )
      expect(p.files.map((f) => f.thread_id)).toEqual(['general'])
      expect(p.nextCursor).toBe('abc_123')
      expect(p.days).toBe(90)
    })
  })
})

describe('files office', () => {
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

  describe('a file that cannot be shown', () => {
    it.each<[string, Uint8Array<ArrayBuffer>, string]>([
      ['is not a zip', new TextEncoder().encode('<html>'), OFFICE_TEXT.damaged],
      ['has a password', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0]), OFFICE_TEXT.locked],
    ])('says why when it %s', async (_n, bytes, why) => {
      open(bytes)
      expect((await screen.findByRole('alert')).textContent).toContain(why)
    })

    it('a large one is not loaded before the owner asks for it', () => {
      const f = open(word(para('Hello')), 6 * 1024 * 1024)
      expect(f).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: TEXT.open })).toBeTruthy()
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
})

// A ZIP opened under Thread files: its folders and files in a table, with name, size and date, and folders to step into. Read only.
describe('files zip', () => {
  const modified = '2026-03-14T00:30:00'
  const file = (path: string, size = 0) => ({ path, dir: false, size, modified })
  const answer = (over: Record<string, unknown>) =>
    toFilesFile(
      {
        thread_id: 'general',
        path: 'trip.zip',
        kind: 'zip',
        size: 900,
        mtime: '2026-11-11T10:00:00.000Z',
        truncated: false,
        more: 0,
        ...over,
      },
      'general',
      'trip.zip',
    )
  async function open(over: Record<string, unknown>) {
    const c = setup()
    const files = {
      list: async (threadId: string, path: string) => ({
        threadId,
        root: '/Users/alex/work',
        path,
        entries: [{ name: 'trip.zip', kind: 'file' as const, size: 900 }],
        more: 0,
      }),
      read: async () => answer(over),
    }
    Object.defineProperty(c, 'files', { value: files, configurable: true })
    renderWith(<PaneFilesZip />, c)
    fireEvent.click(await screen.findByRole('treeitem', { name: 'trip.zip' }))
  }
  const rows = () =>
    within(screen.getByRole('table', { name: 'Files in this ZIP' }))
      .getAllByRole('row')
      .slice(1)
      .map((r) =>
        within(r)
          .getAllByRole('cell')
          .map((c) => c.textContent),
      )

  it('lists a ZIP with folders first, and steps into a folder and back out', async () => {
    await open({
      entries: [file('b10.txt', 2048), file('b9.txt', 5), file('photos/sea/one.jpg', 3), file('photos/two.jpg', 4)],
    })
    await screen.findByRole('table', { name: 'Files in this ZIP' })
    const date = new Date('2026-03-14T00:00:00Z').toLocaleDateString(undefined, { timeZone: 'UTC' })
    expect(rows()).toEqual([
      ['photos', '7 B', ''],
      ['b9.txt', '5 B', date],
      ['b10.txt', '2 KB', date],
    ])
    // a tap on a file does nothing, so the view says why
    expect(screen.getByText(/You can look, but not open a file from here/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Back to the folder above' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'photos' }))
    expect(rows().map((r) => r[0])).toEqual(['sea', 'two.jpg'])
    const back = screen.getByRole('button', { name: 'Back to the folder above' })
    expect(document.activeElement).toBe(back)
    fireEvent.click(screen.getByRole('button', { name: 'sea' }))
    expect(rows().map((r) => r[0])).toEqual(['one.jpg'])
    expect(screen.getByText('photos › sea')).toBeTruthy()
    fireEvent.click(back)
    fireEvent.click(back)
    expect(rows()).toHaveLength(3)
  })

  it('shows why a ZIP could not be read', async () => {
    await open({ kind: 'binary', message: 'Talos could not read this ZIP.' })
    expect(await screen.findByText('Talos could not read this ZIP.')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('drops hidden and malformed entries from the answer, and keeps entries only for a ZIP', () => {
    const entries = [
      file('ok.txt', 1),
      file('app/.env'),
      file('app\\.env'),
      file('NODE_MODULES/a'),
      file(`bad${String.fromCharCode(7)}name`),
      file(''),
      { path: 7 },
      null,
      { path: 'odd', dir: false, size: -4, modified: 'soon' },
    ]
    expect(answer({ entries }).entries).toEqual([
      file('ok.txt', 1),
      { path: 'odd', dir: false, size: 0, modified: null },
    ])
    expect(answer({ kind: 'text', text: 'a', entries }).entries).toBeUndefined()
  })
})
