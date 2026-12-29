import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { type Harness, sleep, startHarness } from './helpers.ts'

// Its waits (waitFor, eventually) are longer than bun's 5 s on a loaded machine.
setDefaultTimeout(t(60_000))

let h: Harness
afterEach(async () => h?.stop())

describe('inbound messages', () => {
  test('the same message re-delivered under a new frame id is consumed, not notified twice', async () => {
    h = await startHarness()
    const first = await h.app.buildMessage('general', 'once only')
    h.app.sendRaw(JSON.stringify(first))
    await h.waitNotes(1)
    expect(h.notes[0]).toMatchObject({ content: 'once only', meta: { thread_id: 'general', trust: 'owner' } })
    // same client_msg_id, signed again as a different frame
    const again = await h.app.buildMessage('general', 'once only', { client_msg_id: first.client_msg_id })
    h.app.sendRaw(JSON.stringify(again))
    await sleep(50) // timing-ok: negative window: the re-delivered message must not be notified a second time
    expect(h.notes).toHaveLength(1)
  })

  test('an attachment whose bytes do not match the signed sha256 is dropped with a note and never saved', async () => {
    h = await startHarness()
    const res = await fetch(`${h.relay.httpUrl}/api/media`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'real bytes',
    })
    const ref = (await res.json()) as Record<string, unknown>
    await h.app.sendMessage('general', 'tampered', {
      attachments: [{ ...ref, sha256: 'a'.repeat(64), role: 'attachment' }],
    })
    await h.waitNotes(1)
    expect(h.notes[0]?.meta.file_path).toBeUndefined()
    expect(h.notes[0]?.content).toContain('could not be fetched or verified')
  })

  test('a refusal the socket swallowed is given again when the relay replays the message, before it is acked as consumed', async () => {
    h = await startHarness()
    const sent = await h.app.sendMessage('nope', 'lost')
    await h.relay.expectFrame('error', (f) => f.ref === sent.id, { direction: 'from_bridge' })
    await h.relay.expectFrame('ack', (f) => f.ref === sent.id && f.stage === 'consumed', { direction: 'from_bridge' })
    // The relay never got that error or the consumed ack (they were buffered on a socket that died), so it replays.
    const mark = h.relay.frames.length
    const raw = h.relay.frames.find((f) => f.direction === 'to_bridge' && f.raw.id === sent.id)?.raw
    h.relay.sendToBridge(raw as Record<string, unknown>)
    const again = await h.relay.expectFrame('error', (f) => f.ref === sent.id, {
      direction: 'from_bridge',
      since: mark,
    })
    expect(again.code).toBe('bad_frame')
    await h.relay.expectFrame('ack', (f) => f.ref === sent.id && f.stage === 'consumed', {
      direction: 'from_bridge',
      since: mark,
    })
    const after = h.relay.frames.slice(mark).filter((f) => f.direction === 'from_bridge')
    const errorAt = after.findIndex((f) => f.raw.type === 'error' && f.raw.ref === sent.id)
    const ackAt = after.findIndex((f) => f.raw.type === 'ack' && f.raw.ref === sent.id && f.raw.stage === 'consumed')
    expect(ackAt).toBeGreaterThan(errorAt)
    expect(h.notes).toHaveLength(0)
  })

  test('history.request pages the Mac store', async () => {
    h = await startHarness()
    for (let i = 1; i <= 3; i++) await h.app.sendMessage('general', `m${i}`)
    await h.waitNotes(3)
    await h.app.sendHistoryRequest('general', { request_id: 'r1', limit: 2 })
    const page = await h.relay.expectFrame('history.page', (f) => f.request_id === 'r1', {
      answerTo: 'r1',
      direction: 'from_bridge',
    })
    expect(page.messages.map((m) => m.text)).toEqual(['m2', 'm3'])
    expect(page.has_more).toBe(true)
  })

  test('the agent cannot upload the bridge key or other protected files', async () => {
    h = await startHarness()
    writeFileSync(join(h.home, 'bridge.env'), 'TALOS_APP_RELAY_URL=x')
    const res = await h.bridge.callTool('reply', {
      thread_id: 'general',
      text: 'x',
      files: [join(h.home, 'bridge.key')],
    })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toContain('protected')
  })
})
