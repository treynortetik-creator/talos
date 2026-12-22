import { describe, expect, it } from 'vitest'
import { buildPushPayload, type PushConfig } from '../src/index.ts'

const cfg = (name: string): PushConfig => ({
  agent: { name },
  notifications: { show_thread_names: 'fixed_only' },
  threads: [],
})

describe('messages_waiting push', () => {
  it('keeps the whole instruction when the agent name is long', () => {
    for (const name of ['Athena Research Assistant PrimeX', 'A'.repeat(32), '😀'.repeat(16)]) {
      const body = buildPushPayload({ template: 'messages_waiting' }, cfg(name)).notification.body
      expect(body.endsWith('Wake its Mac today.')).toBe(true)
      expect(body.length).toBeLessThanOrEqual(80)
      expect((body as unknown as { isWellFormed(): boolean }).isWellFormed()).toBe(true)
    }
    expect(buildPushPayload({ template: 'messages_waiting' }, cfg('Talos')).notification.body).toBe(
      'Your messages have not reached Talos yet. Wake its Mac today.',
    )
  })
})
