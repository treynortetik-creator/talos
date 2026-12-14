// @vitest-environment jsdom
// A common text file (.txt .log .csv .json ...) in a reply shows as a card like a Markdown file: first 200 lines inline, Expand for
// all, Copy all, Download. Real components and media gate, fetch stubbed. Text is only ever drawn as text nodes.
import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { isMarkdownAtt, isTextAtt } from '../../src/features/threads/markdownDoc.ts'
import { AUTO_REHYDRATE_MAX_BYTES } from '../../src/features/threads/media.ts'
import { TextFileCard } from '../../src/features/threads/TextFileCard.tsx'
import {
  cutText,
  parseCsv,
  TEXT_EXPAND_BYTES,
  TEXT_PREVIEW_BYTES,
  TEXT_PREVIEW_LINES,
} from '../../src/features/threads/textFile.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'

const mk = (
  name: string,
  mime = 'application/octet-stream',
  kind: AttachmentRefT['kind'] = 'file',
): AttachmentRefT => ({
  media_id: newId('md'),
  kind,
  role: 'attachment',
  mime,
  name,
  size: 100,
  sha256: 'a'.repeat(64),
})
const client = { onFrame: () => () => {}, fetchMedia: () => {} } as unknown as TalosClient
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')

let body = ''
beforeEach(() => {
  body = ''
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_u: string, init?: RequestInit) =>
      init?.method === 'HEAD' ? new Response(null, { status: 200 }) : new Response(body, { status: 200 }),
    ),
  )
  vi.stubGlobal('requestAnimationFrame', (f: () => void) => setTimeout(f, 0))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const settle = () =>
  act(async () => {
    await new Promise((res) => setTimeout(res, 20))
  })

async function show(text: string, att = mk('run.log', 'text/plain')) {
  body = text
  render(
    <ClientProvider client={client}>
      <TextFileCard att={att} fallback={null} />
    </ClientProvider>,
  )
  await settle()
  return att
}

describe('which attachments draw the text card', () => {
  it.each(['txt', 'json', 'sh'])('.%s (any case) is a text file', (ext) => {
    expect(isTextAtt(mk(`a.${ext}`))).toBe(true)
    expect(isTextAtt(mk(`A.${ext.toUpperCase()}`))).toBe(true)
  })
  it('any text/* mime is, a png or zip is not, and markdown and html keep their own cards', () => {
    expect(isTextAtt(mk('x', 'text/x-whatever'))).toBe(true)
    expect(isTextAtt(mk('a.png', 'image/png'))).toBe(false)
    expect(isTextAtt(mk('a.zip', 'application/zip'))).toBe(false)
    expect(isTextAtt(mk('a.md', 'text/markdown'))).toBe(false)
    expect(isMarkdownAtt(mk('a.md', 'text/markdown'))).toBe(true)
    expect(isTextAtt(mk('a.html', 'text/html', 'html'))).toBe(false)
    expect(isTextAtt(mk('notes.html', 'text/html'))).toBe(false) // an HTML file stays a file chip, never a text card
    expect(isTextAtt(mk('page.htm', 'text/plain'))).toBe(false)
    expect(isTextAtt(mk('a.txt', 'text/plain', 'image'))).toBe(false)
  })
  it('the timeline view draws the text card for a .log, the Markdown card for .md and a chip for a .zip', async () => {
    body = 'hello'
    const view = (att: AttachmentRefT) =>
      render(
        <ClientProvider client={client}>
          <AttachmentView att={att} message={{ attachments: [att] } as never} onOpenImage={() => {}} />
        </ClientProvider>,
      )
    view(mk('a.log', 'text/plain'))
    await settle()
    expect(screen.getByTestId('text-card')).toBeTruthy()
    cleanup()
    view(mk('a.md', 'text/markdown'))
    await settle()
    expect(screen.getByTestId('md-card')).toBeTruthy()
    expect(screen.queryByTestId('text-card')).toBeNull()
    cleanup()
    view(mk('a.zip', 'application/zip'))
    await settle()
    expect(screen.queryByTestId('text-card')).toBeNull()
    expect(screen.queryByTestId('md-card')).toBeNull()
  })
})

describe('cutting the preview', () => {
  it('keeps 200 lines and counts the rest; a short text is whole', () => {
    expect(cutText(lines(250))).toMatchObject({ lines: 250, cut: 'lines' })
    expect(cutText(lines(250)).text.split('\n')).toHaveLength(TEXT_PREVIEW_LINES)
    expect(cutText(lines(3))).toMatchObject({ text: lines(3), lines: 3, cut: null })
  })
  it('cuts one very long line at the byte cap', () => {
    const r = cutText('x'.repeat(5 * 1024 * 1024))
    expect(r.cut).toBe('bytes')
    expect(r.text.length).toBe(TEXT_PREVIEW_BYTES)
  })
})

describe('carriage-return line endings', () => {
  it('caps a carriage-return-delimited log at 200 lines', async () => {
    const records = Array.from({ length: 201 }, (_, i) => 'entry-' + (i + 1))
    await show(records.join('\r'))
    const preview = screen.getByTestId('text-preview').textContent
    expect(preview).toContain('entry-200')
    expect(preview).not.toContain('entry-201')
  })
  it('counts CR, LF and CRLF alike', () => {
    expect(cutText('a\r\nb\rc\nd')).toMatchObject({ lines: 4, cut: null })
    expect(cutText(Array.from({ length: 250 }, () => 'x').join('\r\n'))).toMatchObject({ lines: 250, cut: 'lines' })
    expect(cutText('a\r\n')).toMatchObject({ lines: 1 })
  })
})

describe('the byte cap wins over the line cut', () => {
  it('5000 lines of 1 KB are cut by bytes, and the note says so', async () => {
    const big = Array.from({ length: 5000 }, () => 'z'.repeat(1023)).join('\n')
    expect(cutText(big).cut).toBe('bytes')
    await show(big)
    expect(screen.getByText('Showing the first 64 KB. Expand to see all.')).toBeTruthy()
    expect(screen.queryByText(/first 200 lines/)).toBeNull()
  })
})

describe('Expand is capped', () => {
  it('draws at most 2 MB, says so, and Copy all still writes the whole text', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const huge = `${'q'.repeat(1000)}\n`.repeat(2600) // about 2.6 MB
    await show(huge)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Expand run.log to full screen' }))
    })
    const dialog = screen.getByRole('dialog', { name: 'run.log' })
    expect(dialog.querySelector('pre')?.textContent?.length).toBe(TEXT_EXPAND_BYTES)
    expect(screen.getByText('Showing the first 2 MB. Download for the whole file.')).toBeTruthy()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all of run.log' }))
    })
    expect(writeText).toHaveBeenCalledWith(huge)
  })
  it('a file under the cap has no such note', async () => {
    await show(lines(300))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Expand run.log to full screen' }))
    })
    expect(screen.queryByText(/Download for the whole file/)).toBeNull()
  })
})

describe('a binary file with a text name', () => {
  it('a .ts with a NUL in its first 8 KB is a plain file chip, not a text card', async () => {
    const att = mk('clip.ts', 'application/octet-stream')
    body = `\x47\x40\x00${'a'.repeat(100)}`
    render(
      <ClientProvider client={client}>
        <AttachmentView att={att} message={{ attachments: [att] } as never} onOpenImage={() => {}} />
      </ClientProvider>,
    )
    await settle()
    expect(screen.queryByTestId('text-card')).toBeNull()
    expect(screen.getByRole('link', { name: /clip\.ts/ })).toBeTruthy()
  })
  it('a NUL after the first 8 KB does not matter', async () => {
    await show(`${'a'.repeat(9000)}\x00b`)
    expect(screen.getByTestId('text-card')).toBeTruthy()
  })
})

describe('media states', () => {
  const view = (att: AttachmentRefT, c: TalosClient = client) =>
    render(
      <ClientProvider client={c}>
        <TextFileCard att={att} fallback={null} />
      </ClientProvider>,
    )
  it('a big file the relay dropped says it is only on the Mac, with Load', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 410 })),
    )
    view({ ...mk('big.log', 'text/plain'), size: AUTO_REHYDRATE_MAX_BYTES + 1 })
    await settle()
    expect(screen.getByTestId('media-gone').textContent).toContain('big.log is only on your Mac')
    expect(screen.getByRole('button', { name: 'Load from your Mac' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Expand big.log to full screen' }).hasAttribute('disabled')).toBe(true)
  })
  it('a file the storage setting removed says so, not a failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 410 })),
    )
    const handlers: ((f: unknown) => void)[] = []
    const c = {
      onFrame: (t: string, h: (f: unknown) => void) => {
        if (t === 'error') handlers.push(h)
        return () => {}
      },
      fetchMedia: () => {},
    } as unknown as TalosClient
    const att = { ...mk('old.log', 'text/plain'), size: AUTO_REHYDRATE_MAX_BYTES + 1 }
    view(att, c)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Load from your Mac' }))
    await act(async () => {
      for (const h of handlers)
        h({
          type: 'error',
          media_id: att.media_id,
          code: 'media_removed',
          message: 'Removed from this Mac after 30 days.',
        })
    })
    expect(screen.getByTestId('media-removed').textContent).toContain('old.log was removed from your Mac after 30 days')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('the card', () => {
  it('shows 200 of 250 lines with the note, Expand shows all 250, Escape closes and focus returns to Expand', async () => {
    await show(lines(250))
    const pre = screen.getByTestId('text-preview')
    expect(pre.textContent?.split('\n')).toHaveLength(200)
    expect(pre.textContent).toContain('line 200')
    expect(pre.textContent).not.toContain('line 201')
    expect(screen.getByText('Showing the first 200 lines of 250. Expand to see all.')).toBeTruthy()
    const expand = screen.getByRole('button', { name: 'Expand run.log to full screen' })
    expand.focus()
    await act(async () => {
      fireEvent.click(expand)
    })
    const dialog = screen.getByRole('dialog', { name: 'run.log' })
    expect(dialog.querySelector('pre')?.textContent?.split('\n')).toHaveLength(250)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await settle()
    expect(document.activeElement).toBe(expand)
  })
  it('an empty file shows as empty text, not a read failure, though the relay answers its Range request with 416', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) =>
        new Headers(init?.headers).has('range')
          ? new Response(null, { status: 416 })
          : new Response('', { status: 200 }),
      ),
    )
    await show('', { ...mk('empty.log', 'text/plain'), size: 0 })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Couldn.t read/)).toBeNull()
    expect(document.querySelector('pre')?.textContent).toBe('')
  })
  it('a short file has no note', async () => {
    await show(lines(5))
    expect(screen.queryByText(/Showing the first/)).toBeNull()
  })
  it('a single huge line is cut at the byte cap with a note', async () => {
    await show('y'.repeat(300_000))
    expect(screen.getByTestId('text-preview').textContent?.length).toBe(TEXT_PREVIEW_BYTES)
    expect(screen.getByText('Showing the first 64 KB. Expand to see all.')).toBeTruthy()
  })
  it('the preview is a monospace no-wrap scroll box', async () => {
    await show('a')
    const pre = screen.getByTestId('text-preview')
    expect(pre.className).toContain('whitespace-pre')
    expect(pre.className).toContain('font-mono')
    expect(pre.parentElement?.className).toContain('overflow-auto')
  })
  it('markup in the text shows literally', async () => {
    await show('<script>alert(1)</script> <b>bold</b>')
    expect(screen.getByTestId('text-preview').textContent).toBe('<script>alert(1)</script> <b>bold</b>')
    expect(document.querySelector('script')).toBeNull()
    expect(document.querySelector('b')).toBeNull()
  })
  it('Copy all writes the whole text, not just the preview, and says Copied', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const text = lines(250)
    await show(text)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all of run.log' }))
    })
    expect(writeText).toHaveBeenCalledWith(text)
    expect(screen.getByText('Copied')).toBeTruthy()
  })
  it('Copy all says so when the clipboard refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => Promise.reject(new Error('no'))) },
      configurable: true,
    })
    await show('abc')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all of run.log' }))
    })
    expect(screen.getByText("Couldn't copy")).toBeTruthy()
  })
  it('Download is the raw file with the file name', async () => {
    const att = await show('abc', mk('run.log', 'text/x-log'))
    const a = screen.getByRole('link', { name: 'Download run.log' })
    expect(a.getAttribute('href')).toBe(`/media/${att.media_id}?c=2`)
    expect(a.getAttribute('download')).toBe('run.log')
  })
  it('the saved name is made safe like every other download', async () => {
    await show('abc', mk('../../etc/.pass wd.txt', 'text/plain'))
    expect(screen.getByRole('link', { name: /Download/ }).getAttribute('download')).toBe('pass wd.txt')
  })
  it('the timeline view has one Download, not a second under the card', async () => {
    const att = mk('run.log', 'text/plain')
    body = 'abc'
    render(
      <ClientProvider client={client}>
        <AttachmentView att={att} message={{ attachments: [att] } as never} onOpenImage={() => {}} />
      </ClientProvider>,
    )
    await settle()
    expect(screen.getAllByRole('link', { name: 'Download run.log' })).toHaveLength(1)
    expect(screen.queryByTestId('attachment-share')).toBeNull()
  })
  it('a failed read says so with Retry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) =>
        init?.method === 'HEAD' ? new Response(null, { status: 200 }) : new Response('no', { status: 500 }),
      ),
    )
    render(
      <ClientProvider client={client}>
        <TextFileCard att={mk('run.log', 'text/plain')} fallback={null} />
      </ClientProvider>,
    )
    await settle()
    expect(screen.getByRole('alert').textContent).toContain("Couldn't read run.log")
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })
})

describe('csv', () => {
  it('parses quoted fields, escaped quotes and CRLF; ragged or broken quoting is null', () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
    ])
    expect(parseCsv('a,b\n1\n')).toBeNull()
    expect(parseCsv('a,b\n"open,2\n')).toBeNull()
    expect(parseCsv('a,b\nx"y,2\n')).toBeNull()
    expect(parseCsv('')).toBeNull()
    expect(parseCsv('a,b\n1,2\n\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(parseCsv('a,b\r\n1,2\r\n\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })
  it('a .csv draws a table with the first row as the header', async () => {
    await show('name,qty\nnut,3\n"bolt, big",4\n', mk('stock.csv', 'text/csv'))
    expect(screen.getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['name', 'qty'])
    expect(screen.getAllByRole('cell').map((c) => c.textContent)).toEqual(['nut', '3', 'bolt, big', '4'])
    expect(screen.queryByTestId('text-preview')).toBeNull()
  })
  it('a ragged .csv falls back to the monospace view', async () => {
    await show('a,b\n1,2,3\n', mk('bad.csv', 'text/csv'))
    expect(document.querySelector('table')).toBeNull()
    expect(screen.getByTestId('text-preview').textContent).toBe('a,b\n1,2,3\n')
  })
  it('a csv with markup in a cell shows it literally', async () => {
    await show('a\n<b>x</b>\n', mk('m.csv', 'text/csv'))
    expect(screen.getAllByRole('cell')[0]?.textContent).toBe('<b>x</b>')
    expect(document.querySelector('b')).toBeNull()
  })
})

// A relay that honours Range like the real /media/:id (206 with Content-Range), or ignores it and sends everything (200).
describe('a big file is not downloaded on mount', () => {
  type Call = { range: string | null }
  let calls: Call[]
  let cancelled: boolean
  const relay = (data: string, honour: boolean) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 200 })
        const range = (init?.headers as Record<string, string> | undefined)?.Range ?? null
        calls.push({ range })
        if (honour && range) {
          const m = /bytes=(\d+)-(\d+)/.exec(range) as RegExpExecArray
          const end = Math.min(Number(m[2]), data.length - 1)
          return new Response(data.slice(Number(m[1]), end + 1), {
            status: 206,
            headers: { 'Content-Range': `bytes ${m[1]}-${end}/${data.length}` },
          })
        }
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(data))
              c.close()
            },
            cancel() {
              cancelled = true
            },
          }),
          { status: 200 },
        )
      }),
    )
  const mount = async (att: AttachmentRefT, fallback: React.ReactNode = null) => {
    render(
      <ClientProvider client={client}>
        <TextFileCard att={att} fallback={fallback} />
      </ClientProvider>,
    )
    await settle()
  }
  const big = `${lines(40_000)}\n` // about 400 KB
  beforeEach(() => {
    calls = []
    cancelled = false
  })

  it('asks for the first 64 KB only, and the note says the rest waits for Expand', async () => {
    relay(big, true)
    await mount({ ...mk('big.log', 'text/plain'), size: big.length })
    expect(calls).toEqual([{ range: 'bytes=0-65535' }])
    expect(screen.getByTestId('text-preview').textContent).toContain('line 200')
    expect(screen.getByText('Showing the first 200 lines. Expand to see all.')).toBeTruthy()
  })
  it('Expand loads everything, with no Range', async () => {
    relay(big, true)
    await mount({ ...mk('big.log', 'text/plain'), size: big.length })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Expand big.log to full screen' }))
    })
    await settle()
    expect(calls.map((c) => c.range)).toEqual(['bytes=0-65535', null])
    expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(big.slice(0, TEXT_EXPAND_BYTES))
    expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toContain('line 40000')
  })
  it('Copy all loads everything only when pressed', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    relay(big, true)
    await mount({ ...mk('big.log', 'text/plain'), size: big.length })
    expect(calls).toHaveLength(1)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all of big.log' }))
    })
    await settle()
    expect(calls.map((c) => c.range)).toEqual(['bytes=0-65535', null])
    expect(writeText).toHaveBeenCalledWith(big)
  })
  it('with ClipboardItem, the clipboard write starts inside the click, before the full text has arrived', async () => {
    const data = big
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_u: string, init?: RequestInit) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 200 })
        const range = (init?.headers as Record<string, string> | undefined)?.Range
        if (range)
          return new Response(data.slice(0, 65536), {
            status: 206,
            headers: { 'Content-Range': `bytes 0-65535/${data.length}` },
          })
        await gate // the full file is slow
        return new Response(data, { status: 200 })
      }),
    )
    const items: Record<string, Promise<Blob>>[] = []
    class FakeItem {
      constructor(init: Record<string, Promise<Blob>>) {
        items.push(init)
      }
    }
    vi.stubGlobal('ClipboardItem', FakeItem)
    const write = vi.fn(async (list: FakeItem[]) => {
      await Promise.all(Object.values(items[0] as Record<string, Promise<Blob>>))
      return list
    })
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true })
    await mount({ ...mk('big.log', 'text/plain'), size: data.length })
    // no await between the click and the check: the write must already have been called
    fireEvent.click(screen.getByRole('button', { name: 'Copy all of big.log' }))
    expect(write).toHaveBeenCalledTimes(1)
    expect(writeText).not.toHaveBeenCalled()
    await act(async () => {
      release()
      await settle()
    })
    const blob = await (items[0]?.['text/plain'] as Promise<Blob>)
    expect(blob.type).toBe('text/plain')
    expect(await blob.text()).toBe(data)
    expect(screen.getByText('Copied')).toBeTruthy()
  })
  it('without ClipboardItem it awaits the fetch and then writes the text', async () => {
    vi.stubGlobal('ClipboardItem', undefined)
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    relay(big, true)
    await mount({ ...mk('big.log', 'text/plain'), size: big.length })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all of big.log' }))
    })
    await settle()
    expect(writeText).toHaveBeenCalledWith(big)
  })
  it('when the whole text is already loaded it is written directly', async () => {
    const write = vi.fn(async () => {})
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('ClipboardItem', class {})
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true })
    relay(lines(30), true)
    await mount({ ...mk('s.log', 'text/plain'), size: 300 })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy all of s.log' }))
    })
    expect(writeText).toHaveBeenCalledWith(lines(30))
    expect(write).not.toHaveBeenCalled()
  })
  it('a small file comes back whole in the one request: Expand and Copy ask for nothing more', async () => {
    relay(lines(30), true)
    await mount({ ...mk('s.log', 'text/plain'), size: 300 })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Expand s.log to full screen' }))
    })
    expect(calls).toHaveLength(1)
    expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(lines(30))
  })
  it('a relay that ignores Range and a file over 1 MB: the body is dropped unread, the card says Expand loads it', async () => {
    relay(big, false)
    await mount({ ...mk('big.log', 'text/plain'), size: 5 * 1024 * 1024 })
    expect(cancelled).toBe(true)
    expect(screen.queryByTestId('text-preview')).toBeNull()
    expect(screen.getByText('Large file. Press Expand to load it.')).toBeTruthy()
    expect(calls).toHaveLength(1)
  })
  it('a relay that ignores Range and a small file is read whole', async () => {
    relay(lines(10), false)
    await mount({ ...mk('s.log', 'text/plain'), size: 100 })
    expect(screen.getByTestId('text-preview').textContent).toBe(lines(10))
  })
  it('the NUL check runs on those first bytes: a big binary is a chip without a full download', async () => {
    relay(`\u0047\u0000${'a'.repeat(300_000)}`, true)
    await mount({ ...mk('clip.ts', 'application/octet-stream'), size: 300_002 }, <p>chip</p>)
    expect(screen.getByText('chip')).toBeTruthy()
    expect(calls).toHaveLength(1)
  })
})
