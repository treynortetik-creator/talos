import { describe, expect, it } from 'vitest'
import {
  NATIVE_CAPTURE_EDGE_MAX,
  NATIVE_CAPTURE_MAX_BYTES,
  NATIVE_TO_WEB,
  NativeToWeb,
  WEB_TO_NATIVE,
  WebToNative,
} from '../src/native.ts'

const ok = {
  ready: { type: 'ready', shell_api: 1, features: ['notify', 'badge'], signed_in: false },
  notify: { type: 'notify', title: 'Talos', body: 'hi', navigate: '/t/general', tag: 'general' },
  badge: { type: 'badge', count: 3 },
  open_external: { type: 'open_external', url: 'https://example.com/a?b=1' },
  haptic: { type: 'haptic', kind: 'success' },
  threads: { type: 'threads', items: [{ id: 'general', name: 'General' }] },
  pair_status: { type: 'pair_status', state: 'waiting_pin' },
  companion_state: {
    type: 'companion_state',
    link: 'online',
    mac_online: true,
    busy: false,
    needs: 1,
    working: 2,
    queued: 0,
    on_call: 0,
    unread: 3,
    failed: 0,
    rows: [{ thread_id: 'general', state: 'needs_you' }],
    last_reply: { thread_id: 'general', seq: 48123 },
  },
  companion_reply: {
    type: 'companion_reply',
    req: 'r12',
    thread_id: 'general',
    text: 'Plain text here.',
    truncated: false,
  },
  terminal_view: { type: 'terminal_view', rect: { x: 240, y: 0, width: 880, height: 780 }, session: 'trip' },
  terminal_resume: { type: 'terminal_resume', thread_id: 'trip' },
  terminal_leave: { type: 'terminal_leave' },
  pick_folder: { type: 'pick_folder', req: 'r12', start: '/Users/alex/Projects' },
  dropped_folder: { type: 'dropped_folder', req: 'r12' },
  shell_pane: { type: 'shell_pane', thread_id: 'trip', rect: { x: 760, y: 420, width: 520, height: 360 } },
  shell_pane_close: { type: 'shell_pane_close', thread_id: 'trip' },
  run_witness: {
    type: 'run_witness',
    thread_id: 'trip',
    client_msg_id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V4',
    script_sha256: 'b'.repeat(64),
  },
  capture_ack: { type: 'capture_ack', req: 'r12', ok: true },
  new_pair_code: { type: 'new_pair_code' },
  modal_view: { type: 'modal_view', rect: { x: 380, y: 120, width: 520, height: 420 } },
  controls_view: { type: 'controls_view', rects: [{ x: 900, y: 600, width: 60, height: 24 }] },
} as const

describe('web -> native bridge messages', () => {
  it('accepts every documented message', () => {
    for (const [k, m] of Object.entries(ok)) expect(WebToNative.safeParse(m).success, k).toBe(true)
    expect(Object.keys(WEB_TO_NATIVE).sort()).toEqual(Object.keys(ok).sort())
  })
  it('is strict: unknown fields and unknown types are refused', () => {
    expect(WebToNative.safeParse({ ...ok.badge, extra: 1 }).success).toBe(false)
    expect(WebToNative.safeParse({ type: 'eval', js: 'alert(1)' }).success).toBe(false)
    expect(WebToNative.safeParse({ ...ok.ready, shell_api: 2 }).success).toBe(false)
    expect(WebToNative.safeParse({ ...ok.pair_status, state: 'pinned!' }).success).toBe(false)
    expect(WebToNative.safeParse({ ...ok.badge, count: -1 }).success).toBe(false)
    expect(WebToNative.safeParse({ ...ok.badge, count: 1.5 }).success).toBe(false)
  })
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

describe('companion feed messages', () => {
  const state = ok.companion_state
  it('companion_state is counts and ids only: any extra field, name or text is refused', () => {
    expect(WebToNative.safeParse({ ...state, text: 'hello' }).success).toBe(false)
    expect(
      WebToNative.safeParse({ ...state, rows: [{ thread_id: 'general', state: 'ready', name: 'General' }] }).success,
    ).toBe(false)
    expect(WebToNative.safeParse({ ...state, last_reply: { thread_id: 'general', seq: 1, text: 'hi' } }).success).toBe(
      false,
    )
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
  it('session is optional, "main" or a thread id', () => {
    expect(WebToNative.safeParse({ type: 'terminal_view', rect: null }).success).toBe(true)
    expect(WebToNative.safeParse(view('main')).success).toBe(true)
    expect(WebToNative.safeParse(view('trip')).success).toBe(true)
  })
  it('a hostile session or thread id is refused, not clamped', () => {
    for (const id of HOSTILE_IDS) {
      if (id === 'all' || id === '') expect(WebToNative.safeParse(view(id)).success, id).toBe(false)
      else expect(WebToNative.safeParse(view(id)).success, id).toBe(false)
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
  it('nothing about the shell ever goes shell -> page', () => {
    expect(Object.keys(NATIVE_TO_WEB).filter((k) => k.startsWith('shell'))).toEqual([])
    expect(NativeToWeb.safeParse(pane).success).toBe(false)
  })
})

describe('terminal_sessions (shell -> page)', () => {
  const item = (o: Record<string, unknown> = {}) => ({
    id: 'trip',
    name: 'OC Test',
    state: 'working',
    key: '2',
    panel: 'terminal',
    action: null,
    detail: '',
    ...o,
  })
  const parse = (items: unknown[]) => {
    const r = NativeToWeb.safeParse({ type: 'terminal_sessions', items })
    if (!r.success || r.data.type !== 'terminal_sessions') throw new Error('refused')
    return r.data.items
  }
  it('an unknown state or panel degrades that one tab; the others stay', () => {
    const got = parse([
      item({ id: 'main', name: 'Main', state: 'live', key: '1' }),
      item({ state: 'levitating', panel: 'hologram', action: 'dance' }),
    ])
    expect(got.map((g) => g.id)).toEqual(['main', 'trip'])
    expect(got[1]).toMatchObject({ state: 'unknown', panel: 'note', action: null })
    expect(got[0]?.state).toBe('live')
  })
  it('an item with a hostile id or no name is dropped, not the frame', () => {
    const got = parse([
      item({ id: 'main', name: 'Main' }),
      ...HOSTILE_IDS.map((id) => item({ id })),
      item({ name: '' }),
      'junk',
      null,
      item({ id: 'ok2' }),
    ])
    expect(got.map((g) => g.id)).toEqual(['main', 'ok2'])
  })
  it('a field a newer shell adds is ignored; an older frame without key or detail still reads', () => {
    expect(parse([{ ...item(), badge_color: 'red' }])).toHaveLength(1)
    const old = parse([{ id: 'main', name: 'Main', state: 'live' }])
    expect(old[0]).toMatchObject({ id: 'main', key: null, panel: 'note', detail: '' })
  })
})

describe('native -> web bridge messages', () => {
  const good = {
    navigate: { type: 'navigate', path: '/t/general' },
    compose: { type: 'compose', thread_id: 'general', text: 'hello' },
    enroll_code: { type: 'enroll_code', code: '0123456789ABCDEFGHJKMNPQRS' },
    companion_reply_request: { type: 'companion_reply_request', req: 'r12', thread_id: 'general' },
    companion_replies: { type: 'companion_replies', on: true },
    notify_permission: { type: 'notify_permission', state: 'denied' },
    terminal_sessions: {
      type: 'terminal_sessions',
      items: [
        {
          id: 'main',
          name: 'Main',
          state: 'live',
          key: '1',
          panel: 'terminal',
          action: null,
          detail: 'Main is running.',
        },
      ],
    },
    terminal_resume_result: { type: 'terminal_resume_result', thread_id: 'trip', outcome: 'asked' },
    terminal_select: { type: 'terminal_select', session: 'trip' },
    run_result: { type: 'run_result', client_msg_id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V3', ok: false, reason: 'expired' },
    folder_picked: { type: 'folder_picked', req: 'r12', path: '/Users/alex/Projects' },
    folder_dropped: {
      type: 'folder_dropped',
      req: 'r12',
      name: 'Family recipes',
      drop: '5F0C2E7A9B1D4C3E8A6F7B2D1E9C0A54',
    },
    capture_drop: {
      type: 'capture_drop',
      req: 'r12',
      thread_id: null,
      mime: 'image/png',
      data_b64: 'iVBORw0KGgo=',
      width: 1280,
      height: 800,
      mode: 'region',
    },
  } as const
  it('accepts every documented message', () => {
    for (const [k, m] of Object.entries(good)) expect(NativeToWeb.safeParse(m).success, k).toBe(true)
    expect(Object.keys(NATIVE_TO_WEB).sort()).toEqual(Object.keys(good).sort())
  })
  it('is strict and directional', () => {
    expect(NativeToWeb.safeParse({ ...good.compose, extra: 1 }).success).toBe(false)
    expect(NativeToWeb.safeParse({ type: 'badge', count: 1 }).success).toBe(false)
    expect(WebToNative.safeParse(good.compose).success).toBe(false)
  })
  it('capture_drop: a PNG of at most 8 MB and 2560 px a side, for a pinned thread or none, nothing else about the screen', () => {
    const d = good.capture_drop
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
