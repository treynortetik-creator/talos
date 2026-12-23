// files.sent / files.sent_list (frames-files-sent.ts): the Files sheet's list of files sent in Talos.
import { describe, expect, it } from 'vitest'
import { sentFileType } from '../src/index.ts'

describe('sentFileType: the chip a file is under', () => {
  const f = (kind: string, mime: string, name: string) => sentFileType({ kind, mime, name })
  it('pages: HTML by kind, MIME type or name', () => {
    expect(f('html', 'text/html', 'report.html')).toBe('pages')
    expect(f('file', 'application/octet-stream', 'report.htm')).toBe('pages')
  })
  it('docs: Markdown, PDF and plain text, by MIME type or name', () => {
    expect(f('file', 'text/markdown', 'notes')).toBe('docs')
    expect(f('file', 'application/octet-stream', 'notes.MD')).toBe('docs')
    expect(f('file', 'application/pdf', 'a.pdf')).toBe('docs')
    expect(f('file', 'text/plain; charset=utf-8', 'a.txt')).toBe('docs')
  })
  it('audio and images', () => {
    expect(f('audio', 'audio/mpeg', 'a.mp3')).toBe('audio')
    expect(f('file', 'audio/ogg', 'a.ogg')).toBe('audio')
    expect(f('image', 'image/png', 'a.png')).toBe('images')
  })
})
