import { afterEach, expect, test } from 'bun:test'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const send = async (args: Record<string, unknown>) => {
  h ??= await startHarness()
  return h.bridge.callTool('reply', { thread_id: 'general', text: 'Shall I go on?', ...args })
}
const delivered = () =>
  h?.relay.expectFrame('reply', (r) => r.message.text === 'Shall I go on?', { direction: 'from_bridge' })

test('the delivered message carries the choices, trimmed', async () => {
  const res = await send({ choices: [' Yes ', 'No'] })
  expect(res.isError).toBeFalsy()
  const f = await delivered()
  expect(f?.message.choices).toEqual(['Yes', 'No'])
  // the Mac's own history keeps them too, so a reload still shows the buttons
  expect(h?.bridge.ctx.store.getMessage(f?.message.id ?? '')?.choices).toEqual(['Yes', 'No'])
})
