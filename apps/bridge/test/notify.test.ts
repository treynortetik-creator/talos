import { describe, expect, test } from 'bun:test'
import { challengeHostOk } from '../src/handshake.ts'
import { backlogNotification, shareItemNotification, textNotification } from '../src/notify.ts'

describe('notification meta', () => {
  test('every file reaches the thread, backlog and share', () => {
    const thread = { id: 'general', name: 'General' }
    const files = Array.from({ length: 30 }, (_, i) => ({
      path: `/inbox/f${i + 1}.bin`,
      mime: 'a/b',
      name: `n${i + 1}`,
    }))
    const meta = (n: { meta: Record<string, string | undefined> }) => Object.values(n.meta)
    const seen = (n: { content: string; meta: Record<string, string | undefined> }) =>
      files.filter((f) => n.content.includes(f.path) || meta(n).includes(f.path)).length
    const text = textNotification({ thread, messageId: 'm_1', ts: '2026-10-28T10:00:00.000Z', text: 'look', files })
    const backlog = backlogNotification({
      items: [{ thread, messageId: 'm_1', at: '2026-10-28T10:00:00.000Z', text: 'look' }],
      offlineMs: 20 * 60_000,
      defaultThread: thread,
      ts: '2026-10-28T10:20:00.000Z',
      files,
    })
    const share = shareItemNotification({
      thread,
      frame: {
        token_label: 'Shortcut',
        share_id: 's_1',
        message: { id: 'm_1', created_at: '2026-10-28T10:00:00.000Z', text: '', share_content: {} },
      } as never,
      files,
    })
    for (const n of [text, backlog, share]) {
      expect(seen(n)).toBe(30)
    }
  })
})

describe('ordering, media and handshake', () => {
  test('the handshake refuses a challenge that names another relay host (loopback excepted)', () => {
    expect(challengeHostOk('https://relay.example.com', { relay_host: 'relay.example.com' })).toBe(true)
    expect(challengeHostOk('https://relay.example.com:8443', { relay_host: 'relay.example.com:8443' })).toBe(true)
    expect(challengeHostOk('https://relay.example.com', { relay_host: 'evil.example.net' })).toBe(false)
    expect(challengeHostOk('http://127.0.0.1:3000', { relay_host: 'anything' })).toBe(true)
  })
})
