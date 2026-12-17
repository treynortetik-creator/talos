import { afterEach, expect, test } from 'bun:test'
import { longTimeouts, type SchedHarness, startSched } from '../schedules/harness.ts'

longTimeouts()
let h: SchedHarness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

test('a reason over 280 characters with an emoji at the cut still makes a schedule card', async () => {
  h = await startSched()
  await h.app.sendMessage('inbox', 'remind me about this every weeknight')
  await h.waitNotes(1)
  // 279 letters then an emoji: .slice(0, 280) keeps only its high surrogate
  const reason = `${'a'.repeat(279)}\u{1F319} because the owner asked for it`
  const res = await h.bridge.callTool('schedule_propose', {
    op: 'create',
    thread_id: 'inbox',
    reason,
    name: 'Quiet',
    id: 'quiet',
    when: { type: 'weekdays', time: '22:00' },
    prompt: 'Do the thing.\n',
  })
  expect(res.content[0]?.text).not.toContain('Lone surrogate')
  expect(res.isError, res.content[0]?.text).toBeFalsy()
})
