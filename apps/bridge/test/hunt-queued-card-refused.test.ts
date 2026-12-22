// A card queued while the relay was away, then refused by the relay on the resend after the reconnect.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(180_000))
let h: Harness
afterEach(async () => h?.stop())

const cardArgs = {
  thread_id: 'general',
  kind: 'generic',
  title: 'Refused later',
  primary_label: 'Go',
  kill_label: 'Kill it',
  risk: 'low',
  origin: 'chat',
}

test('a queued card the relay refuses after the reconnect is no longer pending on the Mac', async () => {
  let refuse = false
  h = await startHarness({
    bridge: { random: () => 0 },
    relay: {
      rejectBridgeFrame: (f) =>
        refuse && f.type === 'card.create'
          ? { code: 'bad_frame', message: 'invalid card.create frame at card.kind' }
          : undefined,
    },
  })
  h.bridge.poll = async () => {}
  // the relay is out of reach: neither the socket nor the HTTP fallback takes the card
  ;(h.bridge.ctx.transport as unknown as { http: { post: () => Promise<never> } }).http.post = async () => {
    throw new Error('relay unreachable')
  }
  h.relay.dropBridge()
  await waitFor(() => h.bridge.client?.connected === false, 8000, 'the drop')
  const res = await h.bridge.callTool('card', cardArgs)
  expect(res.isError, res.content[0]?.text).toBeFalsy()
  expect(res.content[0]?.text).toContain('queued')
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1] as string
  expect(h.bridge.ctx.ledger.get(id)?.state).toBe('pending')
  refuse = true
  const before = h.notes.length
  await waitFor(() => h.bridge.client?.connected === true, 10_000, 'the reconnect')
  await waitFor(() => h.bridge.ctx.store.outboxCount() === 0, 8000, 'the refused row to leave the outbox')
  await waitFor(() => h.notes.slice(before).some((n) => n.content.includes(id)), 8000, 'the agent told of the drop')
  // The relay will never show this card (the same refusal inside the tool call expires it: tools/card.ts).
  await waitFor(() => h.bridge.ctx.ledger.get(id)?.state !== 'pending', 8000, 'the card retired')
  // and its history row is gone, like a dropped reply's
  await waitFor(() => h.bridge.ctx.store.getMessage(`m_${id.slice(2)}`) === undefined, 8000, 'the history row removed')
})

test('a queued permission card the relay refuses is let go by the permission relay too', async () => {
  let refuse = false
  h = await startHarness({
    config: ((c: Record<string, unknown>) => ({ ...c, permission_relay: true })) as never,
    bridge: { random: () => 0 },
    relay: {
      rejectBridgeFrame: (f) =>
        refuse && f.type === 'card.create'
          ? { code: 'bad_frame', message: 'invalid card.create frame at card.kind' }
          : undefined,
    },
  })
  h.bridge.poll = async () => {}
  ;(h.bridge.ctx.transport as unknown as { http: { post: () => Promise<never> } }).http.post = async () => {
    throw new Error('relay unreachable')
  }
  h.relay.dropBridge()
  await waitFor(() => h.bridge.client?.connected === false, 8000, 'the drop')
  await h.bridge.ctx.permission.onRequest({
    request_id: 'abcde',
    tool_name: 'Bash',
    description: 'Run it',
    input_preview: 'ls',
  })
  const perm = () => h.bridge.ctx.ledger.list('pending').find((r) => r.binding.kind === 'permission')
  const id = perm()?.id as string
  expect(id).toBeTruthy()
  const waiting = () => (h.bridge.ctx.permission as unknown as { pending: Map<string, unknown> }).pending.has(id)
  expect(waiting()).toBe(true)
  refuse = true
  await waitFor(() => h.bridge.ctx.store.outboxCount() === 0, 20_000, 'the refused row to leave the outbox')
  await waitFor(() => !waiting(), 8000, 'the permission relay to let the card go')
  expect(h.bridge.ctx.ledger.get(id)?.state).not.toBe('pending')
})
