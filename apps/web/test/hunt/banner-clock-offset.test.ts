// The in-app jump banner judges "fresh" on the relay clock (clockOffset), like the reply's created_at.
import { describe, expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { type Banner, watchForBanner } from '../../src/features/threads/bannerWatch.ts'
import { type ClientState, initialClientState } from '../../src/lib/client.ts'

const RELAY_NOW = Date.parse('2026-12-17T09:00:00Z')
const DEVICE_NOW = RELAY_NOW + 3 * 60_000

describe('jump banner with a skewed device clock', () => {
  it('shows a reply that just arrived live', () => {
    const store = createStore<ClientState>(() => ({
      ...initialClientState(),
      connection: 'online',
      clockOffset: RELAY_NOW - DEVICE_NOW,
      threads: [
        { id: 'general', name: 'General', order: 0, notify: 'all' },
        { id: 'work', name: 'Work', order: 1, notify: 'all' },
      ] as never,
    }))
    const shown: Banner[] = []
    const off = watchForBanner(
      store,
      () => 'general',
      (b) => shown.push(b),
      () => DEVICE_NOW,
    )
    const row = {
      id: 'm_01JFAKE0000000000000000000',
      thread_id: 'work',
      author: 'agent',
      kind: 'text',
      text: 'build is green',
      format: 'markdown',
      attachments: [],
      via: 'app',
      created_at: new Date(RELAY_NOW).toISOString(),
    }
    store.setState((s) => ({ messages: { ...s.messages, work: [row as never] } }))
    store.setState((s) => ({ unread: { ...s.unread, work: 1 } }))
    expect(shown.map((b) => b.snippet)).toEqual(['build is green'])
    off()
  })
})
