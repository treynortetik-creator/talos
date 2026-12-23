// @vitest-environment jsdom
// A common text file (.txt .log .csv .json ...) in a reply shows as a card like a Markdown file: first 200 lines inline, Expand for
// all, Copy all, Download. Real components and media gate, fetch stubbed. Text is only ever drawn as text nodes.
import { type AttachmentRefT, newId } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentView } from '../../src/features/threads/Attachments.tsx'
import { isTextAtt } from '../../src/features/threads/markdownDoc.ts'
import { TextFileCard } from '../../src/features/threads/TextFileCard.tsx'
import { TEXT_EXPAND_BYTES } from '../../src/features/threads/textFile.ts'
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
  it('a .csv draws a table with the first row as the header', async () => {
    await show('name,qty\nnut,3\n"bolt, big",4\n', mk('stock.csv', 'text/csv'))
    expect(screen.getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['name', 'qty'])
    expect(screen.getAllByRole('cell').map((c) => c.textContent)).toEqual(['nut', '3', 'bolt, big', '4'])
    expect(screen.queryByTestId('text-preview')).toBeNull()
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
})
