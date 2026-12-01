// The reply tool's `choices`: the short answers the app shows as buttons. Cleaned on the way out, refused in plain words when
// unusable, and absent from the message when not given. Real bridge on the FakeRelay.
import { afterEach, describe, expect, test } from 'bun:test'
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

describe('reply: choices', () => {
  test('the delivered message carries the choices, trimmed', async () => {
    const res = await send({ choices: [' Yes ', 'No'] })
    expect(res.isError).toBeFalsy()
    const f = await delivered()
    expect(f?.message.choices).toEqual(['Yes', 'No'])
    // the Mac's own history keeps them too, so a reload still shows the buttons
    expect(h?.bridge.ctx.store.getMessage(f?.message.id ?? '')?.choices).toEqual(['Yes', 'No'])
  })

  test('no choices: the message has no such field', async () => {
    await send({})
    expect((await delivered())?.message).not.toHaveProperty('choices')
  })

  test('bad choices are an error in plain words and nothing is sent', async () => {
    for (const choices of [
      [],
      ['a', 'b', 'c', 'd', 'e'],
      ['x'.repeat(81)],
      ['Yes', 'Yes'],
      [''],
      ['two\nlines'],
      'Yes',
      [1],
    ]) {
      const res = await send({ choices })
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text).toMatch(/choice/)
    }
    const sent =
      h?.relay.frames.filter((f) => f.frame.type === 'reply' && f.frame.message.text === 'Shall I go on?') ?? []
    expect(sent).toHaveLength(0)
  })
})
