import { describe, expect, it } from 'vitest'
import { fileTypeAllowed, storedMime } from '../src/index.ts'

describe('file types for uploads', () => {
  it('the allowlist has the media and text types and not HTML, SVG or scripts', () => {
    for (const t of ['text/plain', 'text/vtt', 'application/pdf', 'image/png', 'audio/webm', 'video/mp4'])
      expect(fileTypeAllowed(t), t).toBe(true)
    for (const t of [
      'text/html',
      'image/svg+xml',
      'text/xml',
      'application/xml',
      'application/x-sh',
      'text/javascript',
      '',
    ])
      expect(fileTypeAllowed(t), t).toBe(false)
  })
  it('keeps a declared text type only over text bytes', () => {
    expect(storedMime('text/vtt', 'text/plain')).toBe('text/vtt')
    expect(storedMime('text/vtt', 'text/html')).toBe('text/html')
    expect(storedMime('text/plain', 'application/octet-stream')).toBe('application/octet-stream')
    expect(storedMime(null, 'text/plain')).toBe('text/plain')
  })
})
