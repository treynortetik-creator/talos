// A late thread answers only the ask it was made for: a side chat never takes an ordinary message, nor the reverse (newThread.ts).
import { expect, test } from 'vitest'
import { sameAsk } from '../../src/features/threads/newThread.ts'

const t = { id: 'a', name: 'a', kind: 'fixed', order: 0, notify: 'all', archived: false, created_at: 'x' } as never
const side = { ...(t as object), parent_id: 'p', drops: true } as never

test('side chat and ordinary asks are told apart both ways', () => {
  expect(sameAsk(t, {})).toBe(true)
  expect(sameAsk(side, { side: 'p' })).toBe(true)
  expect(sameAsk(side, {})).toBe(false)
  expect(sameAsk(t, { side: 'p' })).toBe(false)
  const gpt = { ...(t as object), agent: 'chatgpt', parent_id: 'not_for_claude' } as never // as the Mac saves it
  expect(sameAsk(gpt, { agent: 'chatgpt' })).toBe(true)
})
