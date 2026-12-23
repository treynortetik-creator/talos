// @vitest-environment node
// The agent's reply as it is being written (protocol reply-partial.ts): the text so far is kept in memory by thread, grows in place, goes
// when the real message arrives in the same update, when the reply is refused, and when the connection is new. Never a row, never saved.
import { REPLY_PARTIAL_FEATURE } from '@talos-app/protocol'
import { mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { takeLanded, useLiveReply } from '../src/features/threads/liveReply.ts'
import { AT, connectedRig, type Rig, STAMP } from './helpers/socket-frames.ts'

let rig: Rig
beforeEach(async () => {
  useLiveReply.getState().clear()
  rig = await connectedRig()
})
afterEach(async () => {
  await rig.stop()
})

const partial = (text: string, over: Record<string, unknown> = {}) =>
  mkFrame('reply.partial', { thread_id: 'general', key: 'toolu_1', text, state: 'writing', ...over } as never)
const live = () => useLiveReply.getState().byThread.general

describe('reply.partial in the app', () => {
  it('the hello lists the feature, so the relay sends the frame to this app', () => {
    const hello = rig.relay.frames.find((f) => f.raw.type === 'hello')?.raw as { client?: { features?: string[] } }
    expect(hello.client?.features).toContain(REPLY_PARTIAL_FEATURE)
  })

  it('grows in place under its thread, in memory only: not a row, not the sequence', async () => {
    rig.relay.sendToApps(partial('The first'))
    await waitFor(() => live()?.text === 'The first', 2000, 'first text')
    rig.relay.sendToApps(partial('The first half of it'))
    await waitFor(() => live()?.text === 'The first half of it', 2000, 'grown text')
    const state = rig.client.store.getState()
    expect(JSON.stringify(state.messages)).not.toContain('first half')
    expect(state.lastSeq).toBe(0)
  })

  it('the real message takes its place: the row goes with it, and another thread is left alone', async () => {
    rig.relay.sendToApps(partial('Half'))
    rig.relay.sendToApps(partial('Elsewhere', { thread_id: 'trip', key: 'toolu_2' }))
    await waitFor(
      () => live()?.text === 'Half' && useLiveReply.getState().byThread.trip !== undefined,
      2000,
      'two rows',
    )
    rig.relay.sendToApps(
      mkFrame('reply', {
        ...STAMP(1),
        message: {
          id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V9',
          thread_id: 'general',
          author: 'agent',
          kind: 'text',
          text: 'Half of an answer, whole.',
          format: 'markdown',
          attachments: [],
          via: 'app',
          created_at: AT,
        },
      } as never),
    )
    await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'the message')
    expect(live()).toBeUndefined()
    expect(useLiveReply.getState().byThread.trip?.text).toBe('Elsewhere')
    expect(takeLanded('general')).toBe(true) // the timeline is told once that this message took over from a live row
    expect(takeLanded('general')).toBe(false)
    expect(takeLanded('trip')).toBe(false)
  })

  it(
    'gone drops its own reply only; a new connection drops every row',
    async () => {
      rig.relay.sendToApps(partial('Half'))
      await waitFor(() => live() !== undefined, 2000, 'row')
      rig.relay.sendToApps(partial('', { state: 'gone', key: 'toolu_other' }))
      rig.relay.sendToApps(partial('Half more'))
      await waitFor(() => live()?.text === 'Half more', 2000, 'still there')
      rig.relay.sendToApps(partial('', { state: 'gone' }))
      await waitFor(() => live() === undefined, 2000, 'gone')
      rig.relay.sendToApps(partial('Again', { key: 'toolu_3' }))
      await waitFor(() => live()?.key === 'toolu_3', 2000, 'a new key replaces')
      const was = rig.client.store.getState().readySeq ?? 0
      rig.relay.dropApps()
      await waitFor(() => (rig.client.store.getState().readySeq ?? 0) > was, 6000, 'a new ready')
      expect(live()).toBeUndefined()
    },
    t(60_000),
  )
})
