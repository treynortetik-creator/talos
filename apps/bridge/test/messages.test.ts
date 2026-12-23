import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ChannelMeta, parseFrame, sha256Hex } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { eventually, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// Its waits (waitFor, eventually) are longer than bun's 5 s on a loaded machine.
setDefaultTimeout(t(60_000))

let h: Harness
afterEach(async () => h?.stop())

describe('inbound messages', () => {
  test('a message in general becomes a notification with thread_id and chat_id general, and passes ChannelMeta', async () => {
    h = await startHarness()
    await h.app.sendMessage('general', 'hello bridge')
    await h.waitNotes(1)
    const n = h.notes[0]
    expect(n?.content).toBe('hello bridge')
    expect(n?.meta.thread_id).toBe('general')
    expect(n?.meta.chat_id).toBe('general')
    expect(n?.meta.thread_name).toBe('General')
    expect(n?.meta.kind).toBe('text')
    expect(n?.meta.trust).toBe('owner')
    expect(n?.meta.user).toBe('owner')
    ChannelMeta.parse(n?.meta)
  })

  test('a re-signed message tells the agent when it was first written', async () => {
    h = await startHarness()
    await h.app.sendMessage('general', 'old words', { original_ts: '2026-10-20T09:00:00.000Z' })
    await h.waitNotes(1)
    const n = h.notes[0]
    expect(n?.content).toContain('old words')
    expect(n?.content).toContain('2026-10-20T09:00:00.000Z')
    expect(n?.meta.written_at).toBe('2026-10-20T09:00:00.000Z')
    ChannelMeta.parse(n?.meta)
  })

  test('acks in two stages: delivered, then consumed after the notification', async () => {
    h = await startHarness()
    const sent = await h.app.sendMessage('general', 'order check')
    await h.waitNotes(1)
    await waitFor(() =>
      h.relay.frames.some(
        (r) =>
          r.frame.type === 'ack' &&
          (r.frame as { ref: string; stage?: string }).ref === sent.id &&
          (r.frame as { stage?: string }).stage === 'consumed',
      ),
    )
    const stages = h.relay.frames
      .filter(
        (r) => r.direction === 'from_bridge' && r.frame.type === 'ack' && (r.frame as { ref: string }).ref === sent.id,
      )
      .map((r) => (r.frame as { stage?: string }).stage ?? 'delivered')
    expect(stages).toEqual(['delivered', 'consumed'])
  })

  test('a delivered receipt goes out, and a seen receipt after the agent touches the thread', async () => {
    h = await startHarness()
    const sent = await h.app.sendMessage('general', 'receipts')
    await h.waitNotes(1)
    await h.relay.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'delivered', {
      direction: 'from_bridge',
    })
    await h.bridge.callTool('set_status', { thread_id: 'general', state: 'working' })
    await h.relay.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'seen', {
      direction: 'from_bridge',
    })
  })

  test('the same message re-delivered under a new frame id is consumed, not notified twice', async () => {
    h = await startHarness()
    const first = await h.app.buildMessage('general', 'once only')
    h.app.sendRaw(JSON.stringify(first))
    await h.waitNotes(1)
    // same client_msg_id, signed again as a different frame
    const again = await h.app.buildMessage('general', 'once only', { client_msg_id: first.client_msg_id })
    h.app.sendRaw(JSON.stringify(again))
    await sleep(150) // timing-ok: negative window: the re-delivered message must not be notified a second time
    await eventually(() => expect(h.notes).toHaveLength(1))
  })

  test('intent=what_did_i_miss prepends the asked line', async () => {
    h = await startHarness()
    await h.app.sendMessage('general', 'first')
    await h.waitNotes(1)
    await h.app.sendMessage('general', 'catch me up', { intent: 'what_did_i_miss' })
    await h.waitNotes(2)
    expect(h.notes[1]?.content).toMatch(/^\(Asked: what did I miss since .+\)\ncatch me up$/)
  })

  test('an attachment is downloaded, checked against the signed sha256 and given as file_path meta', async () => {
    h = await startHarness()
    const bytes = new TextEncoder().encode('quarterly numbers')
    const res = await fetch(`${h.relay.httpUrl}/api/media`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-talos-name': 'numbers.txt' },
      body: bytes,
    })
    const ref = (await res.json()) as Record<string, unknown>
    await h.app.sendMessage('general', 'see attached', { attachments: [{ ...ref, role: 'attachment' }] })
    await h.waitNotes(1)
    const n = h.notes[0]
    expect(n?.meta.kind).toBe('file')
    expect(n?.meta.file_name).toBe('numbers.txt')
    expect(n?.meta.file_mime).toBe('text/plain')
    const path = n?.meta.file_path as string
    expect(path.startsWith(join(h.home, 'media'))).toBe(true)
    expect(await Bun.file(path).text()).toBe('quarterly numbers')
    expect(sha256Hex(new Uint8Array(await Bun.file(path).arrayBuffer()))).toBe(ref.sha256 as string)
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

  test('a message to an unknown thread is rejected with bad_frame and not delivered', async () => {
    h = await startHarness()
    const sent = await h.app.sendMessage('nope', 'lost')
    const err = await h.relay.expectFrame('error', (f) => f.ref === sent.id, { direction: 'from_bridge' })
    expect(err.code).toBe('bad_frame')
    expect(h.notes).toHaveLength(0)
  })

  test('a refusal that could not be sent (the socket had just dropped) is not the end: the replayed message is refused again', async () => {
    h = await startHarness()
    const t = h.bridge.ctx.transport as { sendEphemeral(f: { type: string }): boolean }
    const real = t.sendEphemeral.bind(t)
    const lost: string[] = []
    // the link is gone for exactly the refusal: nothing of it reaches the relay
    t.sendEphemeral = (f) => {
      if (f.type !== 'error') return real(f)
      lost.push(f.type)
      return false
    }
    const sent = await h.app.sendMessage('nope', 'lost')
    await waitFor(() => lost.length === 1, 3000, 'the refusal was tried and lost')
    await h.bridge.inbound?.idle()
    // not marked as dealt with: were it, the relay's replay would be swallowed and the app's row would say "sent" for ever
    expect(h.bridge.ctx.store.hasSeen(String(sent.id))).toBe(false)
    expect(h.bridge.ctx.store.hasSeen(String(sent.client_msg_id))).toBe(false)
    expect(
      h.relay.frames.some((f) => f.direction === 'from_bridge' && f.raw.type === 'ack' && f.raw.stage === 'consumed'),
    ).toBe(false)

    t.sendEphemeral = real
    const raw = h.relay.frames.find((f) => f.direction === 'to_bridge' && f.raw.id === sent.id)?.raw
    h.relay.sendToBridge(raw as Record<string, unknown>) // what the relay does on the next hello: the same frame again
    const err = await h.relay.expectFrame('error', (f) => f.ref === sent.id, { direction: 'from_bridge' })
    expect(err.code).toBe('bad_frame')
    await waitFor(() => h.bridge.ctx.store.hasSeen(String(sent.id)), 3000, 'now it is settled')
    expect(h.notes).toHaveLength(0)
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

  test('a replayed message the Mac did deliver is acked again and nothing is refused', async () => {
    h = await startHarness()
    const sent = await h.app.sendMessage('general', 'hello')
    await h.waitNotes(1)
    await waitFor(() => h.bridge.ctx.store.hasSeen(String(sent.id)), 3000, 'settled')
    const mark = h.relay.frames.length
    const raw = h.relay.frames.find((f) => f.direction === 'to_bridge' && f.raw.id === sent.id)?.raw
    h.relay.sendToBridge(raw as Record<string, unknown>)
    await h.relay.expectFrame('ack', (f) => f.ref === sent.id, { direction: 'from_bridge', since: mark })
    expect(h.relay.frames.slice(mark).some((f) => f.direction === 'from_bridge' && f.raw.type === 'error')).toBe(false)
    expect(h.notes).toHaveLength(1)
  })

  test('history.request pages the Mac store and every frame sent parses', async () => {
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
    for (const r of h.relay.frames.filter((x) => x.direction === 'from_bridge')) {
      expect(parseFrame(r.raw, { direction: 'bridge_to_relay' }).ok, JSON.stringify(r.raw).slice(0, 80)).toBe(true)
    }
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
