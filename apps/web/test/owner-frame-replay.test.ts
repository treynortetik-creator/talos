// @vitest-environment node
// An owner message that comes back in a catch-up batch (sent from another device while this one was away) must read the
// same as the copy the relay sends live as `message.stored`: the same words, the reply it answers, the shared material, the
// memory notes and the files. The live copy is built by the relay (hub-chat.ts); both go through ownerMessageFromFrame.
import { newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AT, connectedRig, type Rig, STAMP } from './helpers/socket-frames.ts'

let rig: Rig
beforeEach(async () => {
  rig = await connectedRig()
})
afterEach(async () => {
  await rig.stop()
})

const file = (kind: 'image' | 'voice_note', role: 'attachment' | 'voice_reply' = 'attachment') => ({
  media_id: `md_${newId('m').slice(2)}`,
  kind,
  role,
  mime: kind === 'image' ? 'image/png' : 'audio/mp4',
  name: kind === 'image' ? 'photo.png' : 'note.m4a',
  size: 1200,
  sha256: 'ab'.repeat(32),
})

const CASES: { name: string; fields: Record<string, unknown> }[] = [
  { name: 'plain text', fields: { text: 'a plain line' } },
  {
    name: 'a share with no note',
    fields: { text: '', share_content: { url: 'https://example.com/page', title: 'A page' } },
  },
  { name: 'a share with a note', fields: { text: 'worth a look', share_content: { text: 'quoted words' } } },
  { name: 'a reply', fields: { text: 'yes, that one', reply_to: 'm_01JABCDEFGHJKMNPQRSTVWXYZ0' } },
  { name: 'a file', fields: { text: 'here it is', attachments: [file('image')] } },
  { name: 'a voice note', fields: { text: '', attachments: [file('voice_note')] } },
  {
    name: 'memory notes',
    fields: { text: 'use these', refs: [{ kind: 'memory', root_id: 'notes', path: 'a.md', sha256: 'cd'.repeat(32) }] },
  },
]

function stored(seq: number, clientMsgId: string, fields: Record<string, unknown>) {
  return {
    ...mkFrame('message', {
      thread_id: 'general',
      client_msg_id: clientMsgId,
      text: '',
      attachments: [],
      device_id: 'd_aaaaaaaaaaaaaaaaaaaa',
      osig: 'A'.repeat(86),
      ...fields,
    }),
    ...STAMP(seq),
  }
}

describe('a stored owner frame replayed in a catch-up batch', () => {
  for (const [i, c] of CASES.entries()) {
    it(`keeps every field of ${c.name}`, async () => {
      const id = newId('m')
      const frame = stored(20 + i, id, c.fields)
      rig.relay.sendToApps(mkFrame('catchup.batch', { from_seq: 0, to_seq: 30, more: false, frames: [frame] }))
      await waitFor(() => rig.client.store.getState().lastSeq === 30, 2000, 'batch applied')
      const m = (rig.client.store.getState().messages.general ?? []).find((x) => x.id === id)
      expect(m).toEqual({
        id,
        thread_id: 'general',
        seq: 20 + i,
        author: 'owner',
        kind: 'text',
        format: 'plain',
        via: 'app',
        receipt: 'sent',
        created_at: AT,
        text: '',
        attachments: [],
        ...c.fields,
      })
    })
  }

  it('still reads an older frame that has none of the newer fields', async () => {
    const id = newId('m')
    rig.relay.sendToApps(
      mkFrame('catchup.batch', { from_seq: 0, to_seq: 30, more: false, frames: [stored(21, id, { text: 'old' })] }),
    )
    await waitFor(() => rig.client.store.getState().lastSeq === 30, 2000, 'batch applied')
    const m = (rig.client.store.getState().messages.general ?? []).find((x) => x.id === id)
    expect(m?.text).toBe('old')
    expect(m).not.toHaveProperty('reply_to')
    expect(m).not.toHaveProperty('share_content')
    expect(m).not.toHaveProperty('refs')
  })

  it('a frame with no relay stamp at all shows the time it was signed', async () => {
    const id = newId('m')
    const frame = stored(22, id, { text: 'unstamped' }) as Record<string, unknown>
    delete frame.relay
    frame.ts = AT
    rig.relay.sendToApps(mkFrame('catchup.batch', { from_seq: 0, to_seq: 30, more: false, frames: [frame] }))
    await waitFor(() => rig.client.store.getState().lastSeq === 30, 2000, 'batch applied')
    const m = (rig.client.store.getState().messages.general ?? []).find((x) => x.id === id)
    expect(m?.created_at).toBe(AT)
  })
})
