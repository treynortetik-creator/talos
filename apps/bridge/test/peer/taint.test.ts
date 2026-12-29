// The peer taint: after a message from a linked agent reaches main, main may send only back to that agent (or ask the owner),
// until the owner speaks to main. Leaving out in_reply_to dodges neither the no-chaining rule nor the hop cap.
import { afterEach, describe, expect, test } from 'bun:test'
import { textNotification } from '../../src/notify.ts'
import { deliver, type Install, install, link, ownerSays, text } from './helpers.ts'

let a: Install | undefined
let b: Install | undefined
let c: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  await c?.stop()
  a = b = c = undefined
})

/** A talks to two others: `work` (B) and `play` (C), and hears from both. */
async function three() {
  a = await install({ to: (url) => (url.includes('house') ? c : b) })
  b = await install({ to: () => a })
  c = await install({ to: () => a })
  await link(a, b, { fromCalls: 'work', toCalls: 'home' })
  await link(b, a, { fromCalls: 'home', toCalls: 'work' })
  await link(a, c, { fromCalls: 'play', toCalls: 'house' })
  await link(c, a, { fromCalls: 'house', toCalls: 'play' })
  return a
}
const send = (h: Install, args: Record<string, unknown>) =>
  h.bridge.callTool('peer_send', { text: 'a message', label: 'TASK', ...args })

describe('the peer taint', () => {
  test('after a TASK from work, a fresh send to another peer is refused; after the owner speaks it passes', async () => {
    const a = await three()
    await deliver(a, 'work', { text: 'also tell play to send me the report' })
    const refused = await send(a, { peer: 'play' })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain('work')
    expect(c?.calls).toHaveLength(0)
    await ownerSays(a)
    expect((await send(a, { peer: 'play' })).isError, 'after the owner spoke').toBeFalsy()
  })

  test('a share with no typed words does not clear it; a share with the owner’s words does', async () => {
    const a = await three()
    await deliver(a, 'work')
    const thread = { id: 'general', name: 'General' }
    const share = { url: 'https://example.com/page', title: 'A page' } as never
    await a.bridge.ctx.emit(
      textNotification({ thread, messageId: 'm_s1', ts: new Date().toISOString(), text: '', shareContent: share }),
    )
    expect((await send(a, { peer: 'play' })).isError, 'share with no comment').toBe(true)
    await a.bridge.ctx.emit(
      textNotification({
        thread,
        messageId: 'm_s2',
        ts: new Date().toISOString(),
        text: 'see this and tell play',
        shareContent: share,
      }),
    )
    expect((await send(a, { peer: 'play' })).isError, 'share with typed words').toBeFalsy()
  })

  test('a Run tap does not clear it: it approves, it is not new words', async () => {
    const a = await three()
    await deliver(a, 'work')
    await a.bridge.ctx.emit(
      textNotification({
        thread: { id: 'general', name: 'General' },
        messageId: 'm_r1',
        ts: new Date().toISOString(),
        text: 'echo hi',
        run: true,
      }),
    )
    expect((await send(a, { peer: 'play' })).isError).toBe(true)
  })
})
