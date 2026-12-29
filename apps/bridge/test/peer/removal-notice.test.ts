// The "N messages to X were not sent: X was removed" row: told once, and told again if the first post did not go out.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { newPeerMessageId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { install, rowsOf } from './helpers.ts'

setDefaultTimeout(t(30_000))

test('a failed removal notice is delivered once on retry', async () => {
  const h = await install()
  try {
    const svc = h.bridge.ctx.peers!
    for (let i = 0; i < 2; i++)
      svc.ledger.queue(
        {
          id: newPeerMessageId(),
          peer: 'work',
          dir: 'out',
          label: null,
          chain: 0,
          in_reply_to: null,
          at: h.clock.now() + 1e9,
        },
        '{}',
      )
    expect(svc.ledger.retirePending('work')).toHaveLength(2)
    const transport = h.bridge.ctx.transport
    const send = transport.sendDurable
    transport.sendDurable = async () => {
      throw new Error('disk full')
    }
    try {
      await svc.announceRemoved()
      expect(svc.ledger.removedUntold()).toHaveLength(2)
    } finally {
      transport.sendDurable = send
    }
    const before = rowsOf(h).length
    await svc.announceRemoved()
    await svc.announceRemoved()
    expect(svc.ledger.removedUntold()).toHaveLength(0)
    expect(rowsOf(h)).toHaveLength(before + 1)
  } finally {
    await h.stop()
  }
})
