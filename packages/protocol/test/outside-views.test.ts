// Terminal and browser frames, app views, pages and links: what third-party text and addresses may not do.

import fc from 'fast-check'
import { describe, expect, it, test } from 'vitest'
import {
  appCsp,
  isShellOpenedText,
  LOCKED_PAGE_CSP,
  PAGE_CSP,
  PAGE_SANDBOX_ATTR,
  parseFrame,
  parseViewMessage,
  RPC_ERR,
  SHELL_OPENED_PREFIX,
  sanitizeExternal,
  VIEW_METHODS,
  verifyOwnerFrame,
} from '../src/index.ts'
import { planLinks, scanLinks } from '../src/memory-links.ts'
import { speakableText } from '../src/speak.ts'
import { contrastProblems, DEFAULT_THEME, validateTheme } from '../src/theme.ts'
import { loadFixtures, loadTestKey } from './helpers.ts'

describe('term frames', () => {
  // The remote terminal's frames (frames-term.ts), piece 1: a read-only view of the agent's tmux pane. A stream of its own: none of
  // these is durable, consumable or stored. Every schema is strict with no defaults, so a frame that parses is exactly what was
  // sent. MUST_REJECT is the list of bodies each frame refuses; the control beside it is the same frame without the fault.
  const fixtures = loadFixtures()
  const clone = <T>(v: T): Record<string, unknown> => structuredClone(v) as Record<string, unknown>

  const OWNER = ['term.open', 'term.resume', 'term.close', 'term.input', 'term.resize'] as const

  describe('term.* frame set', () => {
    it('the signed ones verify under the test key, and a changed byte does not', async () => {
      const key = loadTestKey()
      for (const t of OWNER) {
        expect(await verifyOwnerFrame(fixtures[t] as Record<string, unknown>, key.publicJwk), t).toBe(true)
        expect(
          await verifyOwnerFrame({ ...clone(fixtures[t]), term_id: 'tm_' + '0'.repeat(26) }, key.publicJwk),
          t,
        ).toBe(false)
      }
    })
  })

  describe('MUST_REJECT: every term.* frame refuses what it must', () => {
    it("tier 'type' is allowed on a term.open and a term.opened, and so is 'shell' (a shell open has NO target)", () => {
      for (const t of ['term.open', 'term.opened'] as const) {
        const f = clone(fixtures[t])
        expect(parseFrame({ ...f, tier: 'type' }).ok, `${t} type`).toBe(true)
      }
      expect(parseFrame({ ...clone(fixtures['term.opened']), tier: 'shell' }).ok).toBe(true)
      const { target: _t, ...noTarget } = clone(fixtures['term.open'])
      expect(parseFrame({ ...noTarget, tier: 'shell' }).ok, 'shell open without a target').toBe(true)
      expect(parseFrame({ ...clone(fixtures['term.open']), tier: 'shell' }).ok, 'shell open with a target').toBe(false)
      expect(parseFrame({ ...noTarget, tier: 'view' }).ok, 'view open without a target').toBe(false)
      expect(parseFrame({ ...noTarget, tier: 'type' }).ok, 'type open without a target').toBe(false)
      expect(parseFrame({ ...noTarget, tier: 'shell', target: null }).ok, 'a null target').toBe(false)
    })
  })

  describe("reply.shell_opened (the bridge's notice that a shell was opened)", () => {
    const reply = () => ({
      v: 1,
      id: '01HXTEST0000000000000000AA',
      ts: '2026-11-28T12:00:00.000Z',
      type: 'reply',
      message: {
        id: 'm_01HXTEST00000000000000000A',
        thread_id: 'general',
        author: 'system',
        kind: 'text',
        text: `${SHELL_OPENED_PREFIX}Test Phone.`,
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: '2026-11-28T12:00:00.000Z',
      },
    })
    it("carries only the opener's device id; anything else in it is refused", () => {
      expect(parseFrame({ ...reply(), shell_opened: { device_id: 'd_aaaaaaaaaaaaaaaaaaaa' } }).ok).toBe(true)
      for (const bad of [
        {},
        { device_id: 'nope' },
        { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', extra: 1 },
        true,
        'd_aaaaaaaaaaaaaaaaaaaa',
      ])
        expect(parseFrame({ ...reply(), shell_opened: bad }).ok, JSON.stringify(bad)).toBe(false)
    })
    it('isShellOpenedText accepts exactly the one-line fixed notice', () => {
      expect(isShellOpenedText(`${SHELL_OPENED_PREFIX}Test Phone.`)).toBe(true)
      for (const no of [
        '',
        'A shell on your Mac was opened from',
        `${SHELL_OPENED_PREFIX}Phone`,
        `${SHELL_OPENED_PREFIX}Ph\none.`,
        `${SHELL_OPENED_PREFIX}${'x'.repeat(100)}.`,
        `x${SHELL_OPENED_PREFIX}Phone.`,
      ])
        expect(isShellOpenedText(no), no).toBe(false)
    })
  })
})

describe('browser frames', () => {
  // The browser panel's frames (frames-browser.ts, feature browser-view/1): a stream of its own, copied closely from the terminal's.
  // None of these is durable, consumable or stored. Every schema is strict with no defaults, so a frame that parses is exactly what
  // was sent. MUST_REJECT lists the bodies each frame refuses; the control beside it is the same frame without the fault.
  const fixtures = loadFixtures()
  const clone = <T>(v: T): Record<string, unknown> => structuredClone(v) as Record<string, unknown>

  const OWNER = ['browser.open', 'browser.close', 'browser.input'] as const

  describe('browser.* frame set', () => {
    it('the signed ones verify under the test key, and a changed byte does not', async () => {
      const key = loadTestKey()
      for (const t of OWNER) {
        expect(await verifyOwnerFrame(fixtures[t] as Record<string, unknown>, key.publicJwk), t).toBe(true)
        expect(
          await verifyOwnerFrame({ ...clone(fixtures[t]), view_id: `bv_${'0'.repeat(26)}` }, key.publicJwk),
          t,
        ).toBe(false)
      }
    })
  })

  describe('browser.frame and browser.tabs', () => {
    it('browser.closed keeps its old shape: installable_mb is refused there (an older page parses it strictly and would drop the close)', () => {
      const closed = { ...clone(fixtures['browser.closed']), why: 'refused', reason: 'Not installed.' }
      expect(parseFrame({ ...closed, installable_mb: 190 }).ok).toBe(false)
    })
    it('an old browser.closed and browser.open (no new field) still parse to exactly what was sent', () => {
      for (const t of ['browser.open', 'browser.closed'] as const) {
        const r = parseFrame(fixtures[t])
        expect(r.ok).toBe(true)
        if (r.ok) expect(r.frame).toEqual(fixtures[t])
      }
    })
  })
})

describe('app host', () => {
  // MCP Apps: the view -> host message parser (a view is third-party code; nothing here may throw).
  const call = (method: string, params?: unknown, id: string | number | null = 1) => ({
    jsonrpc: '2.0',
    method,
    ...(id === null ? {} : { id }),
    ...(params === undefined ? {} : { params }),
  })

  describe('parseViewMessage', () => {
    it('parses each supported method with its real shape', () => {
      const ok = (m: unknown) => parseViewMessage(m)
      expect(
        ok(
          call('ui/initialize', {
            protocolVersion: '2026-01-26',
            appInfo: { name: 'a', version: '1' },
            appCapabilities: { availableDisplayModes: ['inline'] },
          }),
        ),
      ).toMatchObject({ ok: true, kind: 'request', method: 'ui/initialize' })
      expect(ok(call('ui/notifications/initialized', {}, null))).toMatchObject({ ok: true, kind: 'notification' })
      expect(ok(call('ping'))).toMatchObject({ ok: true, kind: 'request' })
      expect(
        ok(call('tools/call', { name: 'read_note', arguments: { id: 'n1' }, _meta: { progressToken: 'p' } })),
      ).toMatchObject({ ok: true, method: 'tools/call' })
      expect(ok(call('ui/message', { role: 'user', content: { type: 'text', text: 'hi' } }))).toMatchObject({
        ok: true,
      })
      expect(ok(call('ui/open-link', { url: 'https://example.com/a' }))).toMatchObject({ ok: true })
      expect(ok(call('ui/request-display-mode', { mode: 'fullscreen' }))).toMatchObject({ ok: true })
      expect(ok(call('ui/notifications/size-changed', { width: 10, height: 20 }, null))).toMatchObject({
        ok: true,
        kind: 'notification',
      })
      expect(ok(call('ui/notifications/request-teardown', {}, null))).toMatchObject({ ok: true })
      expect(ok(call('notifications/message', { level: 'info', data: 'x' }, null))).toMatchObject({ ok: true })
      expect(Object.keys(VIEW_METHODS)).toHaveLength(10)
    })

    it('bad params are -32602 (with the id for requests)', () => {
      expect(parseViewMessage(call('tools/call', {}, 3))).toMatchObject({
        ok: false,
        id: 3,
        code: RPC_ERR.INVALID_PARAMS,
      })
      expect(parseViewMessage(call('tools/call', { name: '' }, 3))).toMatchObject({ ok: false, code: -32602 })
      expect(parseViewMessage(call('tools/call', { name: 'x'.repeat(129) }, 3))).toMatchObject({
        ok: false,
        code: -32602,
      })
      expect(
        parseViewMessage(call('tools/call', { name: 'a', arguments: { x: 'y'.repeat(17 * 1024) } }, 3)),
      ).toMatchObject({ ok: false, code: -32602 })
      expect(parseViewMessage(call('ui/request-display-mode', { mode: 'pip2' }, 4))).toMatchObject({
        ok: false,
        code: -32602,
      })
      expect(parseViewMessage(call('ui/notifications/size-changed', { width: -1 }, null))).toMatchObject({
        ok: false,
        drop: true,
      })
      expect(
        parseViewMessage(call('ui/notifications/size-changed', { width: Number.POSITIVE_INFINITY }, null)),
      ).toMatchObject({ ok: false })
    })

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

describe('memory links', () => {
  // The one rule for links in a note, shared by the bridge and the app: what is code, what is a link, how the app pairs its
  // reading with the Mac's list, and that a hostile note costs time in proportion to its size.
  const names = (t: string) => scanLinks(t).map((l) => `${l.kind === 'wiki' ? 'w' : 'r'}:${l.target}`)

  describe('what is code', () => {
    test('inline spans: same-length run closes; other lengths do not; an escaped tick is plain', () => {
      expect(names('`[[A]]` [[B]] ``[[C]] ` x`` [[D]]')).toEqual(['w:B', 'w:D'])
      expect(names('``a ` [[A]] `` [[B]]')).toEqual(['w:B'])
      expect(names('``a ` b [[A]] c [[B]]')).toEqual(['w:A', 'w:B'])
      expect(names('a \\` [[A]] \\` `[[B]]` [[C]]')).toEqual(['w:A', 'w:C'])
      expect(names('`a` [[A]] `b` [[B]] `c')).toEqual(['w:A', 'w:B'])
    })
    test('fences: unclosed runs to the end, longer fences hold shorter ones, a shorter closer does not close', () => {
      expect(names('[[A]]\n```\n[[B]]\n')).toEqual(['w:A'])
      expect(names('````\n```\n[[B]]\n```\n````\n[[A]]')).toEqual(['w:A'])
      expect(names('~~~\n[[B]]\n```\n[[C]]\n~~~\n[[A]]')).toEqual(['w:A'])
      expect(names('```md\n[[B]]\n``\n[[C]]\n```\n[[A]]')).toEqual(['w:A'])
      expect(names('``` x`y\n[[A]]\n')).toEqual(['w:A']) // a backtick in the info string: not a fence, so plain text
    })
  })

  describe('pairing the app’s reading with the Mac’s list', () => {
    const entry = (text: string, path: string | null) => ({ text, path })
    test('the same scanner on both sides: positional, repeats share an entry', () => {
      const t = '[x](a.md) `c` [[b|x]] [x](a.md)'
      const plan = planLinks(t, [entry('x', 'a.md'), entry('x', 'b.md')], 'n.md')
      expect(plan.slotOf({ kind: 'rel', target: 'a.md', text: 'x' })).toBe(0)
      expect(plan.slotOf({ kind: 'wiki', target: 'b', text: 'x' })).toBe(1)
    })
  })
})

describe('speak html tags', () => {
  const say = (md: string) => speakableText(md).text

  describe('real HTML tags are still dropped', () => {
    it.each([
      ['Hi <b>there</b> <a href="x">link</a><br/> ok', 'Hi there link ok'],
      ['<details open><summary>Logs</summary>x</details>', 'Logs x'],
      ['<input type="checkbox" checked> done', 'done'],
      ['<video controls src="a.mp4"></video> clip', 'clip'],
      ['<cite>A</cite> <var>x</var> <tt>y</tt>z<wbr>w', 'A x y z w'],
      ['<a href = "x">go</a>', 'go'],
      ['<img src="a.png" alt> hi', 'hi'],
      ['<span aria-hidden>x</span>', 'x'],
      ['<td colspan=2 nowrap>x', 'x'],
      ['<div {...props}>x</div>', 'x'],
      ['<my-el data-x="1">e</my-el> <my-widget>w</my-widget>', 'e w'],
      ['<Foo bar="1">x</Foo>', 'x'],
      ['a<Foo />b', 'a b'],
      ['<menu>m</menu> <slot>s</slot> <marquee>q</marquee> <nobr>n</nobr> <math>x</math>', 'm s q n x'],
    ])('%j', (input, spoken) => {
      expect(say(input)).toBe(spoken)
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

    // A custom theme saved before themes became colours-only still has radius and fonts: it applies, colours only.
    it('accepts a legacy theme with radius and fonts, ignores their contents and returns it without them', () => {
      for (const legacy of [
        { radius: { '--radius-card': 6 }, fonts: { '--font-ui': 'inter' } },
        { radius: 'anything', fonts: ['Comic Sans', 'url(f.woff)'] },
        { radius: null, fonts: 7 },
      ]) {
        const r = validateTheme({ ...clone(), ...legacy })
        expect(r.ok, JSON.stringify(legacy)).toBe(true)
        if (r.ok) {
          expect(Object.keys(r.theme).sort()).toEqual(['dark', 'light', 'name'])
          expect(r.theme.light).toEqual(DEFAULT_THEME.light)
        }
      }
      expect(validateTheme({ ...clone(), radius: {}, fonts: {}, extra: 1 }).ok).toBe(false)
    })

    it('checks every required pair in both modes', () => {
      for (const [mode, name, bg] of [
        ['dark', '--text-2', '--bg'],
        ['light', '--accent-text', '--bg'],
        ['dark', '--on-accent', '--accent'],
        ['light', '--on-chrome', '--chrome'],
        ['dark', '--text', '--surface'],
      ] as const) {
        const t = clone()
        t[mode][name] = t[mode][bg]
        expect(contrastProblems(t as never).join('\n'), `${mode} ${name}`).toContain(name)
      }
    })
  })
})

describe('clip property', () => {
  // Property tests (fast-check) for cutting text to a length: sanitizeExternal (the cut every card title, summary and quoted
  // message goes through) and clipUnits. A cut at N UTF-16 units must never exceed N and never leave half of a surrogate pair,
  // whatever well-formed text comes in, with an emoji at the cut point.
  const SEED = 20261121
  const unit = fc.oneof(
    { weight: 5, arbitrary: fc.constantFrom('a', 'b', ' ', 'é', '字') },
    { weight: 3, arbitrary: fc.constantFrom('\u{1F600}', '\u{1F468}‍\u{1F469}', '\u{10FFFF}', '\u{1F1EB}\u{1F1F7}') },
  )
  const text = fc.array(unit, { maxLength: 80 }).map((u) => u.join(''))
  const wellFormed = (s: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)

  describe('cutting text to a length', () => {
    it('sanitizeExternal never exceeds its limit and never leaves half a pair', () => {
      fc.assert(
        fc.property(text, fc.integer({ min: 1, max: 90 }), (t, max) => {
          const out = sanitizeExternal(t, max)
          expect(out.length).toBeLessThanOrEqual(max)
          expect(wellFormed(out)).toBe(true)
        }),
        { seed: SEED, numRuns: 2000 },
      )
    })
  })
})
