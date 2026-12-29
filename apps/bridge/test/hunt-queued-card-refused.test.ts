// A card queued while the relay was away, then refused by the relay on the resend after the reconnect.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(180_000))
let h: Harness
afterEach(async () => h?.stop())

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
