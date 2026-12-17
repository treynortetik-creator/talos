import { afterEach, expect, test } from 'bun:test'
import { CARD_RELAY, type Harness, startHarness } from '../helpers.ts'

let h: Harness
afterEach(async () => h?.stop())
const text = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? '').join('')

test('a long topic ending in an emoji is not cut into half a character', async () => {
  h = await startHarness({ relay: CARD_RELAY })
  const topic = `${'a'.repeat(199)}\u{1F331} and more`
  const r = await h.bridge.callTool('create_thread', { name: 'Garden', topic })
  expect(text(r)).not.toContain('Lone surrogate')
  expect(r.isError).toBeFalsy()
})
