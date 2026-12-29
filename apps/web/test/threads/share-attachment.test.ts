import { describe, expect, it, vi } from 'vitest'
import {
  deliveryMode,
  fetchAttachmentFile,
  nativeShareMedia,
  safeFileName,
} from '../../src/features/threads/shareAttachment.ts'

const att = { media_id: 'md_01HZX', name: 'notes.pdf', mime: 'application/pdf' }
const bytes = new TextEncoder().encode('%PDF-1.4 hello')

describe('safeFileName text extensions', () => {
  it('still forces the type extension where the own one could run or render', () => {
    expect(safeFileName('run.sh', 'text/plain')).toBe('run.txt')
    expect(safeFileName('x.log', 'text/html')).toBe('x.html')
    expect(safeFileName('photo.log', 'image/png')).toBe('photo.png')
  })
})

describe('safeFileName', () => {
  it('trims whitespace before stripping leading dots, so " .." cannot come out as ".."', () => {
    expect(safeFileName(' ..', 'application/pdf')).toBe('file.pdf')
    expect(safeFileName(' ..', 'application/x-unknown')).toBe('file')
    expect(safeFileName('  ..hidden.pdf ', 'application/pdf')).toBe('hidden.pdf')
  })
  it('drops path parts and C0/C1 controls', () => {
    expect(safeFileName('../../etc/passwd.txt', 'text/plain')).toBe('passwd.txt')
    expect(safeFileName('a\\b\\notes.pdf', 'application/pdf')).toBe('notes.pdf')
    expect(safeFileName('re\u0000po\u001frt\u007f\u0085\u009f.pdf', 'application/pdf')).toBe('report.pdf')
  })
  it('strips bidi overrides, isolates and line/paragraph separators', () => {
    expect(safeFileName('inv‮efdp.exe', 'application/pdf')).toBe('invefdp.pdf')
    expect(safeFileName('a⁦b⁧c⁨d⁩e.pdf', 'application/pdf')).toBe('abcde.pdf')
  })
})

describe('fetchAttachmentFile', () => {
  const ok = () => new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
  it('builds a File with the attachment type (not the response type) and the safe name', async () => {
    const f = await fetchAttachmentFile({ ...att, name: 'invoice.exe' }, { fetchImpl: async () => ok() })
    expect(f.name).toBe('invoice.pdf')
    expect(f.type).toBe('application/pdf')
    expect(f.size).toBe(bytes.length)
  })
  it('asks the relay with the page sign-in and a signal', async () => {
    const fetchImpl = vi.fn(async (_u: string, _i?: RequestInit) => ok())
    await fetchAttachmentFile(att, { fetchImpl })
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/media/md_01HZX?c=2')
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ credentials: 'same-origin' })
    expect(fetchImpl.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('deliveryMode and the native share message', () => {
  const posted: unknown[] = []
  const shell = (extra: Record<string, unknown> = {}) => {
    const w: Record<string, unknown> = {
      Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' },
      webkit: { messageHandlers: { talosShareMedia: { postMessage: (m: unknown) => posted.push(m) } } },
      ...extra,
    }
    w.top = w
    return w
  }
  it('Capacitor with the handler is native; the message carries only path, name and type', () => {
    posted.length = 0
    const w = shell()
    expect(deliveryMode(w)).toBe('native')
    expect(nativeShareMedia({ ...att, name: 'in‮voice.exe', size: 5 } as never, w)).toBe(true)
    expect(posted).toEqual([{ path: '/media/md_01HZX', name: 'invoice.pdf', mime: 'application/pdf' }])
  })
  it('a look-alike frame is not a shell', () => {
    const w = shell()
    w.top = {}
    expect(deliveryMode(w)).toBe('link')
  })
})

describe('downloading an attached Office document (relay stores it as application/zip)', () => {
  it('still turns a runnable or unknown archive extension into .zip', () => {
    expect(safeFileName('tool.jar', 'application/zip')).toBe('tool.zip')

    expect(safeFileName('notes', 'application/zip')).toBe('notes.zip')
  })
})
