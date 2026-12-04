// The most files one message carries is one exported number, and the `message` frame and the stored `Message` both refuse one over it.
import { describe, expect, it } from 'vitest'
import { MAX_MESSAGE_ATTACHMENTS, Message, MessageFrame } from '../src/index.ts'

const file = (i: number) => ({
  media_id: `md_${'0'.repeat(25)}${'0123456789ABCDEFGHJK'[i % 20]}`,
  kind: 'file' as const,
  role: 'attachment' as const,
  mime: 'text/plain',
  name: `f${i}.txt`,
  size: 1,
  sha256: '0'.repeat(64),
})
const files = (n: number) => Array.from({ length: n }, (_, i) => file(i))

describe('MAX_MESSAGE_ATTACHMENTS', () => {
  it('is what the message frame accepts and no more', () => {
    const frame = (n: number) => ({
      id: '01JABCDEFGHJKMNPQRSTVWXYZ0',
      v: 1,
      type: 'message' as const,
      ts: '2026-10-31T12:00:00.000Z',
      thread_id: 'general',
      client_msg_id: 'm_01JABCDEFGHJKMNPQRSTVWXYZ0',
      text: 'hi',
      attachments: files(n),
      device_id: 'd_aaaaaaaaaaaaaaaaaaaa',
      osig: 'A'.repeat(86),
    })
    expect(MessageFrame.safeParse(frame(MAX_MESSAGE_ATTACHMENTS)).success).toBe(true)
    expect(MessageFrame.safeParse(frame(MAX_MESSAGE_ATTACHMENTS + 1)).success).toBe(false)
  })

  it('is what a stored message accepts and no more', () => {
    const msg = (n: number) => ({
      id: 'm_01JABCDEFGHJKMNPQRSTVWXYZ0',
      thread_id: 'general',
      author: 'owner' as const,
      kind: 'text' as const,
      attachments: files(n),
      created_at: '2026-10-31T12:00:00.000Z',
    })
    expect(Message.safeParse(msg(MAX_MESSAGE_ATTACHMENTS)).success).toBe(true)
    expect(Message.safeParse(msg(MAX_MESSAGE_ATTACHMENTS + 1)).success).toBe(false)
  })
})
