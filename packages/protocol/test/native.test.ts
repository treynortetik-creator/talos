import { describe, expect, it } from 'vitest'
import { NATIVE_CAPTURE_EDGE_MAX, NATIVE_CAPTURE_MAX_BYTES, NativeToWeb, WebToNative } from '../src/native.ts'

const ok = {
  ready: { type: 'ready', shell_api: 1, features: ['notify', 'badge'], signed_in: false },
  badge: { type: 'badge', count: 3 },
  pair_status: { type: 'pair_status', state: 'waiting_pin' },
  shell_pane: { type: 'shell_pane', thread_id: 'trip', rect: { x: 760, y: 420, width: 520, height: 360 } },
  shell_pane_close: { type: 'shell_pane_close', thread_id: 'trip' },
} as const

describe('web -> native bridge messages', () => {
  it('open_external allows http(s) and mailto only', () => {
    for (const url of ['http://a.example', 'https://a.example/x', 'mailto:me@example.com'])
      expect(WebToNative.safeParse({ type: 'open_external', url }).success, url).toBe(true)
    for (const url of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'tel:123',
      'data:text/html,hi',
      'intent://x',
      '//a.example',
      '',
    ])
      expect(WebToNative.safeParse({ type: 'open_external', url }).success, url).toBe(false)
  })
})

const HOSTILE_IDS = [
  '../etc',
  'Trip',
  't-trip',
  '=agent',
  'a;b',
  'a b',
  'trip\n',
  '',
  'all',
  '1trip',
  'x'.repeat(33),
  'trip:0',
  '$(id)',
]

describe('terminal_view session and terminal_resume (page -> shell, untrusted)', () => {
  const view = (session: unknown) => ({ type: 'terminal_view', rect: null, session })
  it('a hostile session or thread id is refused, not clamped', () => {
    for (const id of HOSTILE_IDS) {
      expect(WebToNative.safeParse(view(id)).success, id).toBe(false)
      expect(WebToNative.safeParse({ type: 'terminal_resume', thread_id: id }).success, `resume ${id}`).toBe(false)
    }
    for (const bad of [null, 7, ['trip'], { id: 'trip' }]) expect(WebToNative.safeParse(view(bad)).success).toBe(false)
  })
})

describe('shell_pane (page -> shell, untrusted): where the owner shell goes, never what it runs or reads', () => {
  const pane = ok.shell_pane
  it('carries no input, command, environment or tab of its own', () => {
    for (const extra of [
      { input: 'ls\n' },
      { text: 'ls' },
      { command: '/bin/sh' },
      { env: {} },
      { tab: 2 },
      { focus: true },
    ])
      expect(WebToNative.safeParse({ ...pane, ...extra }).success, JSON.stringify(extra)).toBe(false)
    expect(WebToNative.safeParse({ ...ok.shell_pane_close, input: 'exit' }).success).toBe(false)
  })
})

describe('native -> web bridge messages', () => {
  const d = {
    type: 'capture_drop',
    req: 'r12',
    thread_id: null,
    mime: 'image/png',
    data_b64: 'iVBORw0KGgo=',
    width: 1280,
    height: 800,
    mode: 'region',
  } as const
  it('capture_drop: a PNG of at most 8 MB and 2560 px a side, for a pinned thread or none, nothing else about the screen', () => {
    expect(NativeToWeb.safeParse({ ...d, thread_id: 'general' }).success).toBe(true)
    const fit = Math.floor(NATIVE_CAPTURE_MAX_BYTES / 3) * 4
    expect(NativeToWeb.safeParse({ ...d, data_b64: 'A'.repeat(fit) }).success).toBe(true)
    for (const bad of [
      { data_b64: 'A'.repeat(fit + 8) },
      { data_b64: 'not base64!' },
      { data_b64: 'AAA' },
      { mime: 'image/jpeg' },
      { width: 0 },
      { height: NATIVE_CAPTURE_EDGE_MAX + 1 },
      { width: 12.5 },
      { mode: 'screen' },
      { thread_id: 'All' },
      { req: 'has space' },
      { window_title: 'Mail' },
    ])
      expect(NativeToWeb.safeParse({ ...d, ...bad }).success, JSON.stringify(bad).slice(0, 60)).toBe(false)
    expect(WebToNative.safeParse(d).success).toBe(false)
  })
})

describe('in-app paths (notify.navigate and native navigate)', () => {
  const bad = [
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\\/evil.example',
    '/\u0000x',
    '/a b',
    '//evil.example',
    '/.//evil.example',
    'https://evil.example',
    'evil',
    '',
    '/media/med_x',
    '/%6dedia/x',
    '/%61pi/devices',
    '/%256dedia/x',
    '/%2fevil.example',
    '/%5cevil.example',
    '/%0a',
    '/api/devices',
    '/x\'"<',
  ]
  const good = ['/', '/t/general', '/t/general?m=1#top', '/settings/devices', '/a/../b']
  it('notify.navigate and navigate {path} accept only a safe in-app path', () => {
    for (const p of bad) {
      expect(
        WebToNative.safeParse({ type: 'notify', title: 't', body: 'b', navigate: p }).success,
        JSON.stringify(p),
      ).toBe(false)
      expect(NativeToWeb.safeParse({ type: 'navigate', path: p }).success, JSON.stringify(p)).toBe(false)
    }
    for (const p of good) {
      expect(WebToNative.safeParse({ type: 'notify', title: 't', body: 'b', navigate: p }).success, p).toBe(true)
      expect(NativeToWeb.safeParse({ type: 'navigate', path: p }).success, p).toBe(true)
    }
  })
})
