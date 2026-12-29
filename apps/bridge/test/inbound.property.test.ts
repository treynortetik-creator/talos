import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { nullLogger } from '../src/log.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(120_000))

let h: Harness | undefined
let b2: Bridge | undefined
afterEach(async () => {
  await b2?.stop()
  b2 = undefined
  await h?.stop()
  h = undefined
})

const STALE_MS = 20 * 60_000 // past BACKLOG_AFTER_MS (15 minutes): a replayed message this old is folded into a backlog note

function told(x: Harness, idOfText: Map<string, string>): string[] {
  const out: string[] = []
  for (const n of x.notes) {
    if (n.meta.kind === 'text') {
      const text = n.content.split('\n').at(-1) as string
      // the note's own id and its text must agree: the right message, not only some message
      if (idOfText.get(text) !== n.meta.message_id) throw new Error(`note ${n.meta.message_id} carries ${text}`)
      out.push(n.meta.message_id as string)
    } else if (n.meta.kind === 'backlog') {
      for (const m of n.content.matchAll(/\] (m\d+)(?: \(|$)/gm)) out.push(idOfText.get(m[1] as string) as string)
      if (n.meta.message_id !== idOfText.get(n.content.match(/\] (m\d+)(?: \(|$)(?![\s\S]*\] m\d+)/m)?.[1] as string))
        throw new Error('a backlog note names a different newest message in its meta')
    }
  }
  return out
}

test('replayed messages and a new frame for the same words reach the agent exactly once across a restart', async () => {
  h = await startHarness()
  const x = h
  const first = await x.app.buildMessage('general', 'm1')
  const waiting = await x.app.buildMessage('general', 'm2')
  const fresh = await x.app.buildMessage('general', 'm3')
  const resend = await x.app.buildMessage('general', 'm1', { client_msg_id: first.client_msg_id })
  const ids = new Map([
    ['m1', first.client_msg_id as string],
    ['m2', waiting.client_msg_id as string],
    ['m3', fresh.client_msg_id as string],
  ])
  const send = (frame: Record<string, unknown>, seq: number, age = 0) =>
    x.relay.sendToBridge({ ...frame, relay: { seq, received_at: new Date(Date.now() - age).toISOString() } })
  send(first, 1)
  await waitFor(() => told(x, ids).length === 1 && x.relay.buffered().length === 0, 10000, 'first message consumed')
  await x.bridge.stop()
  send(waiting, 2, STALE_MS)
  send(resend, 3)
  send(fresh, 4)
  const env = loadEnv({ TALOS_APP_HOME: x.home, TALOS_APP_RELAY_URL: x.relay.httpUrl, TALOS_APP_BRIDGE: '1' })
  const b = await Bridge.create({ env, logger: nullLogger, inbound: { settleMs: 20, maxSettleMs: 200 } })
  b.setEmit(async (note) => {
    x.notes.push(note)
  })
  b2 = b
  b.start()
  await waitFor(() => b.client?.connected === true, 10_000, 'the second bridge to connect')
  send(fresh, 4)
  await waitFor(() => told(x, ids).length >= 3, 10000, 'replayed messages')
  await waitFor(() => x.relay.buffered().length === 0, 10000, 'relay drained')
  await b.inbound?.idle()
  expect(told(x, ids)).toEqual([...ids.values()])
})
