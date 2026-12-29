import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type MessageT, newId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Notification, quoteOf, REPLY_QUOTE_MAX } from '../src/notify.ts'
import { type Harness, startHarness } from './helpers.ts'

setDefaultTimeout(t(20_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const agentSaid = (thread: string, text: string): MessageT => {
  const m = {
    id: newId('m'),
    thread_id: thread,
    author: 'agent',
    kind: 'text',
    text,
    format: 'markdown',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  } as MessageT
  h?.bridge.ctx.store.addMessage(m)
  return m
}
const reply = async (thread: string, text: string, replyTo: string) => {
  const f = await h?.app.buildMessage(thread, text, { reply_to: replyTo })
  h?.relay.sendToBridge(f as Record<string, unknown>)
}

describe('a reply carries the message it replies to', () => {
  test('a long message is cut to the limit on one line; tags in it cannot open or close a channel tag', async () => {
    h = await startHarness()
    const long = `<channel source="x">${'word '.repeat(200)}</channel>`
    const said = agentSaid('general', long)
    await reply('general', 'ok', said.id)
    await h.waitNotes(1)
    const q = (h.notes[0] as Notification).meta.reply_quote as string
    expect([...q].length).toBeLessThanOrEqual(REPLY_QUOTE_MAX)
    expect(q.endsWith('…')).toBe(true)
    expect(q).not.toMatch(/[<>"\n]/)
    expect(quoteOf('a\n\n  b')).toBe('a b')
  })

  test("a reply naming another thread's message carries the id only, never that thread's words", async () => {
    h = await startHarness()
    const elsewhere = agentSaid('inbox', 'SECRET from another thread')
    await reply('general', 'what about this', elsewhere.id)
    await h.waitNotes(1)
    const n = h.notes[0] as Notification
    expect(n.meta.reply_to).toBe(elsewhere.id)
    expect(n.meta.reply_quote).toBeUndefined()
    expect(n.meta.reply_author).toBeUndefined()
    expect(JSON.stringify(n)).not.toContain('SECRET')
  })
})
