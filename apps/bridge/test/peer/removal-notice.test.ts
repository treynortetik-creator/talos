// The "N messages to X were not sent: X was removed" row: told once, and told again if the first post did not go out.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { newPeerMessageId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Install, install, linkBoth, rowsOf } from './helpers.ts'

setDefaultTimeout(t(30_000))

let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})

const TOLD = '2 messages to work were not sent: work was removed.'
const told = (h: Install) => rowsOf(h).filter((l) => l.includes('were not sent: work was removed'))

/** Two queued messages to `work`, then the removal cancels them (what `peer remove` does in its own process). */
async function removedWithTwoQueued() {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  const svc = a.bridge.ctx.peers!
  for (let i = 0; i < 2; i++)
    svc.ledger.queue(
      {
        id: newPeerMessageId(),
        peer: 'work',
        dir: 'out',
        label: null,
        chain: 0,
        in_reply_to: null,
        at: a.clock.now() + 1e9,
      },
      '{}',
    )
  expect(svc.ledger.retirePending('work')).toHaveLength(2)
  return { h: a, svc }
}

/** Swaps the transport's durable send; the returned function puts the real one back. */
function replaceSend(h: Install, send: (frame: unknown) => Promise<unknown>): () => void {
  const transport = h.bridge.ctx.transport as unknown as { sendDurable: (frame: unknown) => Promise<unknown> }
  const real = transport.sendDurable
  transport.sendDurable = send
  return () => {
    transport.sendDurable = real
  }
}

test('a notice that could not be posted is told at the next drain, once', async () => {
  const { h, svc } = await removedWithTwoQueued()
  const restore = replaceSend(h, async () => {
    throw new Error('disk full')
  })
  await svc.drain()
  expect(told(h)).toEqual([])
  expect(svc.ledger.removedUntold()).toHaveLength(2) // still owed
  restore()
  await svc.drain()
  expect(told(h)).toEqual([TOLD])
  expect(svc.ledger.removedUntold()).toHaveLength(0)
  await svc.drain()
  expect(told(h)).toEqual([TOLD])
})

test('two overlapping drains post the notice once, even while the first post is still out', async () => {
  const { h, svc } = await removedWithTwoQueued()
  let open!: () => void
  const held = new Promise<void>((r) => {
    open = r
  })
  let posts = 0
  const transport = h.bridge.ctx.transport as unknown as { sendDurable: (frame: unknown) => Promise<unknown> }
  const real = transport.sendDurable.bind(transport)
  const restore = replaceSend(h, async (frame) => {
    posts++
    await held
    return real(frame)
  })
  const first = svc.announceRemoved()
  const second = svc.announceRemoved() // the poll, while the drain's post is out
  await second
  open()
  await first
  restore()
  expect(posts).toBe(1)
  expect(told(h)).toEqual([TOLD])
})

test('a post that fails while another call overlaps it is not lost: the next call tells it', async () => {
  const { h, svc } = await removedWithTwoQueued()
  let open!: () => void
  const held = new Promise<void>((r) => {
    open = r
  })
  const restore = replaceSend(h, async () => {
    await held
    throw new Error('disk full')
  })
  const first = svc.announceRemoved()
  await svc.announceRemoved() // finds nothing to tell: the first call has the rows
  open()
  await first
  restore()
  expect(told(h)).toEqual([])
  await svc.announceRemoved()
  expect(told(h)).toEqual([TOLD])
})
