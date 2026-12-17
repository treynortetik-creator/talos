import { afterEach, expect, test } from 'bun:test'
import { type Harness, startHarness } from '../helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

const base = {
  thread_id: 'general',
  kind: 'decision',
  title: 'Ship the release?',
  primary_label: 'Ship',
  kill_label: 'Kill release',
  risk: 'low',
  origin: 'chat',
}

test('card refuses an empty approve-button label', async () => {
  h = await startHarness()
  const r = await h.bridge.callTool('card', { ...base, primary_label: '' })
  expect(r.isError).toBe(true)
})

test('card refuses a whitespace-only approve-button label', async () => {
  h = await startHarness()
  const r = await h.bridge.callTool('card', { ...base, primary_label: '   ' })
  expect(r.isError).toBe(true)
})

test('card refuses an empty title', async () => {
  h = await startHarness()
  const r = await h.bridge.callTool('card', { ...base, title: '' })
  expect(r.isError).toBe(true)
})
