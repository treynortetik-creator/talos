import { describe, expect, it } from 'vitest'
import { appCsp, LOCKED_PAGE_CSP, PAGE_CSP, PAGE_SANDBOX_ATTR, parseViewMessage } from '../src/index.ts'
import { DEFAULT_THEME, validateTheme } from '../src/theme.ts'

describe('app host', () => {
  // MCP Apps: the view -> host message parser (a view is third-party code; nothing here may throw).
  const call = (method: string, params?: unknown, id: string | number | null = 1) => ({
    jsonrpc: '2.0',
    method,
    ...(id === null ? {} : { id }),
    ...(params === undefined ? {} : { params }),
  })

  describe('parseViewMessage', () => {
    it('open-link takes https/http only: javascript:, data:, file: and whitespace tricks are refused', () => {
      for (const url of [
        'javascript:alert(1)',
        'data:text/html,hi',
        'file:///etc/passwd',
        ' https://example.com',
        'https://exa\nmple.com',
        'tauri://x',
      ])
        expect(parseViewMessage(call('ui/open-link', { url }, 5)), url).toMatchObject({ ok: false, code: -32602 })
    })
  })
})

describe('csp', () => {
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
})

describe('theme', () => {
  const clone = () => structuredClone(DEFAULT_THEME) as unknown as Record<string, Record<string, unknown>>
  const withColor = (value: unknown) => {
    const t = clone()
    t.light['--accent'] = value
    return t
  }

  describe('theme format', () => {
    for (const bad of [
      'url(https://example.com/a.png)',
      'var(--bg)',
      '#fff;}body{display:none',
      'expression(alert(1))',
      '#fff',
      'red',
      '#12345g',
      '#ff0000 ',
      'rgb(0 0 0)',
    ]) {
      it(`refuses the colour ${JSON.stringify(bad)}`, () => {
        const r = validateTheme(withColor(bad))
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.error).not.toContain('\n')
      })
    }
  })
})
