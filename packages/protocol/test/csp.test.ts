import { describe, expect, it } from 'vitest'
import { appCsp, LOCKED_PAGE_CSP, PAGE_CSP, PAGE_SANDBOX_ATTR } from '../src/index.ts'

describe('appCsp (the page policy shared by the relay and the service worker)', () => {
  it('is the exact policy for an https origin, with a wss connect-src', () => {
    expect(appCsp('https://relay.example.com')).toBe(
      [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "style-src-attr 'unsafe-inline'",
        "img-src 'self' blob: data:",
        "media-src 'self' blob:",
        "font-src 'self'",
        "connect-src 'self' wss://relay.example.com",
        "manifest-src 'self'",
        "worker-src 'self'",
        "frame-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "object-src 'none'",
      ].join('; '),
    )
  })

  it('uses ws:// and keeps the port for an http origin', () => {
    expect(appCsp('http://localhost:8080')).toContain("connect-src 'self' ws://localhost:8080;")
  })

  it('refuses an unreadable origin instead of emitting a policy', () => {
    expect(() => appCsp('not an origin')).toThrow()
  })
})

describe('the policies agent-made pages run under, pinned word for word', () => {
  // The relay tests compare a response header to these constants; this pins the constants themselves, so loosening one
  // (a connect-src, allow-same-origin, allow-forms, a popup or top-navigation right) fails here.
  it('PAGE_CSP: sandboxed with scripts only, nothing loads from the network, no connect-src', () => {
    expect(PAGE_CSP).toBe(
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:",
    )
    expect(PAGE_CSP).not.toMatch(
      /connect-src|allow-same-origin|allow-forms|allow-popups|allow-top-navigation|allow-modals/,
    )
    expect(PAGE_CSP).not.toMatch(/https?:|\*|'self'/)
  })

  it('LOCKED_PAGE_CSP: sandboxed, nothing loads, no script', () => {
    expect(LOCKED_PAGE_CSP).toBe("sandbox; default-src 'none'")
  })

  it('the frame attribute allows script and nothing else, never the same origin', () => {
    expect(PAGE_SANDBOX_ATTR).toBe('allow-scripts')
  })
})
