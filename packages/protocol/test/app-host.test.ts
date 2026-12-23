// MCP Apps: the view -> host message parser (a view is third-party code; nothing here may throw).
import { describe, expect, it } from 'vitest'
import {
  APP_MESSAGE_MAX_CHARS,
  parseViewMessage,
  RPC_ERR,
  UiMessageParams,
  uiMessageText,
  VIEW_METHODS,
} from '../src/index.ts'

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
    expect(ok(call('ui/message', { role: 'user', content: { type: 'text', text: 'hi' } }))).toMatchObject({ ok: true })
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

  it('drops over 256 KiB and an unmeasurable payload (cycle, bigint)', () => {
    expect(
      parseViewMessage(call('notifications/message', { data: 'x'.repeat(APP_MESSAGE_MAX_CHARS) }, null)),
    ).toMatchObject({ ok: false, drop: true })
    const cyc: Record<string, unknown> = { jsonrpc: '2.0', method: 'ping', id: 1 }
    cyc.self = cyc
    expect(parseViewMessage(cyc)).toMatchObject({ ok: false, drop: true })
    expect(parseViewMessage({ jsonrpc: '2.0', method: 'ping', id: 1, params: { n: 1n } })).toMatchObject({
      ok: false,
      drop: true,
    })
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

describe('ui/message text', () => {
  const text = (content: unknown) => {
    const p = UiMessageParams.safeParse({ content })
    return p.success ? uiMessageText(p.data) : 'PARSE_FAIL'
  }
  it('refuses non-text blocks, empty text and over 4,000 characters, never trims', () => {
    expect(text({ type: 'image', data: 'x' })).toBeUndefined()
    expect(text([{ type: 'text', text: 'a' }, { type: 'resource' }])).toBeUndefined()
    expect(text({ type: 'text', text: '' })).toBeUndefined()
    expect(text({ type: 'text', text: 'x'.repeat(4001) })).toBeUndefined()
    expect(text({ type: 'text', text: 'x'.repeat(4000) })).toHaveLength(4000)
    expect(text('just a string')).toBe('PARSE_FAIL')
  })
})
