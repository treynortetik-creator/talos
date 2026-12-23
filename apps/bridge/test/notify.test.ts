import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import { challengeHostOk } from '../src/handshake.ts'
import { backlogNotification, cardActionNotification, shareItemNotification, textNotification } from '../src/notify.ts'
import { ChannelMeta, loadFrameFixturesForTests } from './fixtures-protocol.ts'
import { eventually, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// Its waits (waitFor, eventually) are longer than bun's 5 s on a loaded machine.
setDefaultTimeout(t(40_000))

let h: Harness
afterEach(async () => h?.stop())

describe('notification meta', () => {
  test('a thread name with quotes, angle brackets, semicolons and newlines is sanitized in every meta value', async () => {
    h = await startHarness({
      config: (c) => ({
        ...c,
        threads: c.threads.map((t) => (t.id === 'general' ? { ...t, name: 'Ops "<b>x</b>";\nz' } : t)),
      }),
    })
    await h.app.sendMessage('general', 'hi')
    await h.waitNotes(1)
    expect(h.notes[0]?.meta.thread_name).toBe('Ops __b_x_/b____z')
    for (const v of Object.values(h.notes[0]?.meta ?? {})) expect(v).not.toMatch(/[<>"\r\n;]/)
    ChannelMeta.parse(h.notes[0]?.meta)
  })

  test('files past the tenth are named in the text of a message, a backlog and a share, so no path is lost', () => {
    const thread = { id: 'general', name: 'General' }
    const files = Array.from({ length: 13 }, (_, i) => ({
      path: `/inbox/f${i + 1}.bin`,
      mime: 'a/b',
      name: `n${i + 1}`,
    }))
    const meta = (n: { meta: Record<string, string | undefined> }) => Object.values(n.meta)
    const seen = (n: { content: string; meta: Record<string, string | undefined> }) =>
      files.filter((f) => n.content.includes(f.path) || meta(n).includes(f.path)).length
    const text = textNotification({ thread, messageId: 'm_1', ts: '2026-10-28T10:00:00.000Z', text: 'look', files })
    const backlog = backlogNotification({
      items: [{ thread, messageId: 'm_1', at: '2026-10-28T10:00:00.000Z', text: 'look' }],
      offlineMs: 20 * 60_000,
      defaultThread: thread,
      ts: '2026-10-28T10:20:00.000Z',
      files,
    })
    const share = shareItemNotification({
      thread,
      frame: {
        token_label: 'Shortcut',
        share_id: 's_1',
        message: { id: 'm_1', created_at: '2026-10-28T10:00:00.000Z', text: '', share_content: {} },
      } as never,
      files,
    })
    for (const n of [text, backlog, share]) {
      expect(seen(n)).toBe(13)
      for (const f of files.slice(10)) expect(n.content).toContain(f.path)
      expect(ChannelMeta.safeParse(n.meta).success).toBe(true)
    }
    // ten or fewer: nothing added
    expect(
      textNotification({ thread, messageId: 'm_1', ts: 't', text: 'look', files: files.slice(0, 10) }).content,
    ).toBe('look')
  })
})

describe('protocol fixtures', () => {
  test('every relay->bridge fixture is accepted or answered with an error, never a crash, and the bridge keeps working', async () => {
    h = await startHarness()
    const fixtures = loadFrameFixturesForTests()
    const { parseFrame } = await import('@talos-app/protocol')
    let sent = 0
    for (const [name, f] of Object.entries(fixtures)) {
      const p = parseFrame(f, { direction: 'relay_to_bridge' })
      if (!p.ok) continue // frames of other directions
      if (['challenge', 'ready', 'hello.bridge'].includes(name) || f.type === 'challenge' || f.type === 'ready')
        continue
      h.relay.sendToBridge(f, { durable: false })
      sent++
    }
    expect(sent).toBeGreaterThan(5)
    await sleep(t(400)) // lets the bridge work through every fixture before the connection is checked
    await eventually(() => expect(h.relay.bridgeConnected).toBe(true))
    await h.app.sendMessage('general', 'still alive')
    await waitFor(() => h.notes.some((n) => n.content === 'still alive'), 4000, 'the bridge still works')
  })
})

describe('ordering, media and handshake', () => {
  test('frames buffered at the relay while the bridge was down arrive in relay order, once each', async () => {
    h = await startHarness({ startBridge: false })
    for (const [i, t] of ['A', 'B', 'C'].entries()) {
      h.relay.sendToBridge({
        ...(await h.app.buildMessage('general', t)),
        relay: { seq: i + 1, received_at: new Date().toISOString() },
      })
    }
    h.bridge.start()
    await h.waitNotes(3)
    await sleep(100) // timing-ok: negative window: no frame is delivered twice
    await eventually(() => expect(h.notes.map((n) => n.content)).toEqual(['A', 'B', 'C']))
  })

  test('media.fetch re-uploads a file the Mac still has', async () => {
    h = await startHarness()
    const { writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const p = join(h.home, 'media', 'note.txt')
    writeFileSync(p, 'old media')
    await h.bridge.callTool('attach', { thread_id: 'general', path: p })
    const f = await h.relay.expectFrame('reply', (r) => r.message.kind === 'file', { direction: 'from_bridge' })
    const id = f.message.attachments[0]?.media_id as string
    h.relay.media.delete(id)
    h.relay.sendToBridge(await h.app.buildMediaFetch(id), { durable: false })
    await waitFor(() => h.relay.media.has(id), 3000, 're-upload')
    expect(new TextDecoder().decode(h.relay.media.get(id)?.bytes)).toBe('old media')
    // an id the Mac does not know is just logged
    h.relay.sendToBridge(await h.app.buildMediaFetch('md_01JBF3V7Q8K2M4N6P8R0S2T4V6'), { durable: false })
    await sleep(100) // timing-ok: negative window: an unknown media id must not take the bridge down
    await eventually(() => expect(h.relay.bridgeConnected).toBe(true))
  })

  test('the handshake refuses a challenge that names another relay host (loopback excepted)', () => {
    expect(challengeHostOk('https://relay.example.com', { relay_host: 'relay.example.com' })).toBe(true)
    expect(challengeHostOk('https://relay.example.com:8443', { relay_host: 'relay.example.com:8443' })).toBe(true)
    expect(challengeHostOk('https://relay.example.com', { relay_host: 'evil.example.net' })).toBe(false)
    expect(challengeHostOk('http://127.0.0.1:3000', { relay_host: 'anything' })).toBe(true)
  })
})

describe('the KILL notice names the button the owner tapped (issue 1621)', () => {
  const base = {
    thread: { id: 'general', name: 'General' },
    ts: '2026-10-28T00:00:00.000Z',
    payloadPath: '/p',
    payloadHash: 'sha256:x',
  }
  test('a kill says which label was tapped, so an option on the kill button is visible to Main', () => {
    const n = cardActionNotification({
      ...base,
      card: { id: 'c_x', title: 'Pick', primary_label: 'Approve PR', kill_label: 'Reject "PR"\nnow' },
      action: 'kill',
    })
    expect(n.content).toContain(`→ KILL (owner tapped "Reject 'PR' now"). Do not run it.`)
  })
})
