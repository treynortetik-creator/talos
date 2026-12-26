// The reply tool notes a shell command written as inline code (the web app draws no Run button on those). The note goes on the
// tool result only; the message is sent as written. Real bridge on the FakeRelay.
import { afterEach, describe, expect, test } from 'bun:test'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const B = '`'
const FENCE = B.repeat(3)
const NOTE = 'Already sent, so do not send it again. Next time put a command in its own ```sh block so Run appears:'
const say = async (t: string) => {
  h ??= await startHarness()
  const res = await h.bridge.callTool('reply', { thread_id: 'general', text: t })
  return { res, out: res.content[0]?.text ?? '' }
}

describe('reply: a command in inline code', () => {
  test('inline `git status` gets a note on the result; the message goes out unchanged', async () => {
    const text = `Check it with ${B}git status${B} please.`
    const { res, out } = await say(text)
    expect(res.isError).toBeFalsy()
    expect(out).toMatch(/^sent \(id: m_[0-9A-HJKMNP-TV-Z]{26}\)/)
    expect(out).toContain(`${NOTE} ${B}git status${B}`)
    const f = await h?.relay.expectFrame('reply', (r) => r.message.text === text, { direction: 'from_bridge' })
    expect(f?.message.text).toBe(text)
  })

  test('a span inside a ``` or ~~~ fence gets no note', async () => {
    const { out } = await say(`${FENCE}md\nuse ${B}git status${B}\n${FENCE}\n\n~~~\n${B}npm test${B}\n~~~\n`)
    expect(out).not.toContain('Run appears')
  })
})
