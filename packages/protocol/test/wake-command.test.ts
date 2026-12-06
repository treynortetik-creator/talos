// The `command` wake (wake-file.ts): one bounded line of slash command text for an SDK thread's session; nothing else carries text.
import { describe, expect, it } from 'vitest'
import { WAKE_COMMAND_MAX, WakeFile } from '../src/wake-file.ts'

const base = { v: 1, thread_id: 'work', message_ids: [], at: '2026-12-04T12:00:00.000Z', reason: 'control' }

describe('WakeFile command', () => {
  it('takes a one-line command up to the bound', () => {
    expect(WakeFile.safeParse({ ...base, action: 'command', text: '/compact keep the plan' }).success).toBe(true)
    expect(
      WakeFile.safeParse({ ...base, action: 'command', text: `/${'x'.repeat(WAKE_COMMAND_MAX - 1)}` }).success,
    ).toBe(true)
  })
  it('refuses an oversized, empty, multi-line or missing text', () => {
    for (const text of [`/${'x'.repeat(WAKE_COMMAND_MAX)}`, '', '/a\n/b', '/a\u0000b', '/a b', undefined])
      expect(WakeFile.safeParse({ ...base, action: 'command', ...(text === undefined ? {} : { text }) }).success).toBe(
        false,
      )
  })
  it('strips text from any other action: only a command carries it', () => {
    expect(WakeFile.parse({ ...base, action: 'park', text: '/compact' })).not.toHaveProperty('text')
    expect(
      WakeFile.parse({ ...base, message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'], text: '/compact' }),
    ).not.toHaveProperty('text')
  })
})
