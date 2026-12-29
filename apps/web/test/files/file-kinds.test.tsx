import { FILES_WORDING } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OfficePreview } from '../../src/features/files/OfficePreview.tsx'
import { OFFICE_TEXT, openZip } from '../../src/features/files/office/zip.ts'
import { createSocketFiles, toFilesFile, toFilesListing, toFilesSentPage } from '../../src/lib/socketFiles.ts'
import { deck, type Parts, para, shape, word, workbook, zip } from './officeFiles.ts'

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
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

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

  describe('a Word document', () => {
    it('omits deleted and hidden text', async () => {
      open(
        word(
          para('Visible') +
            '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Kept</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del><w:r><w:rPr><w:vanish/></w:rPr><w:t>secret</w:t></w:r></w:p>',
        ),
      )
      expect(await screen.findByText('Visible')).toBeTruthy()
      expect(document.body.textContent).not.toMatch(/gone|secret/)
    })
  })

  it('skips hidden slides in the preview', async () => {
    const parts = deck([shape('First'), shape('Private'), shape('Last')])
    const name = 'ppt/slides/slide1.xml'
    parts[name] = String(parts[name]).replace('<p:sld ', '<p:sld show="0" ')
    open(parts)
    await screen.findByText('First')
    fireEvent.click(screen.getByRole('button', { name: 'Next slide' }))
    expect(await screen.findByText('Last')).toBeTruthy()
  })

  describe('an Excel workbook', () => {
    it('shows a sheet as Excel lays it out, with dates and percentages readable, and switches sheets', async () => {
      open(
        workbook(
          [
            [
              'Sales',
              '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2" hidden="1"><c r="A2" t="inlineStr"><is><t>private row</t></is></c></row><row r="3"><c r="A3" s="1"><v>45292</v></c><c r="B3" s="2"><v>0.25</v></c><c r="C3"><v>0.30000000000000004</v></c><c r="D3"><f>SUM(C1:C2)</f></c></row>',
            ],
            ['Costs', '<row r="1"><c r="A1" t="inlineStr"><is><t>Rent</t></is></c></row>'],
            ['Private', '<row r="1"><c r="A1"><v>1</v></c></row>', 'hidden'],
          ],
          ['Day', 'Total'],
        ),
      )
      const table = within(await screen.findByRole('table'))
      for (const value of ['2024-01-01', '25%', '0.3', '=SUM(C1:C2)']) expect(table.getByText(value)).toBeTruthy()
      expect(table.queryByText('private row')).toBeNull()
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
      const z = openZip(zip(many(7, 15 * MB)))
      const got = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => z.read(`p${i}`)))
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
