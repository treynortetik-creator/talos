import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, newPeerMessageId } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Install, install, link } from '../peer/helpers.ts'

setDefaultTimeout(t(60_000))
let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})

test('an address-change card asks the owner about a job-status frame they never sent', async () => {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  const { url } = await link(a, b, { fromCalls: 'work', toCalls: 'home' }, { fleet: true })
  const svc = a.bridge.ctx.peers!
  const id = newPeerMessageId()
  const now = a.clock.now()
  const body = JSON.stringify({
    v: 1,
    id,
    from: 'linked',
    text: 'job status?',
    chain: 0,
    from_peer_task: false,
    sent_at: new Date(now).toISOString(),
    kind: 'fleet_status',
    jobs: [],
  })
  svc.ledger.queueQuiet({ id, peer: 'work', at: now + 3_600_000 }, body, url)
  a.bridge.ctx.config.update((c) => ({
    ...c,
    peers: c.peers.map((p) => (p.name === 'work' ? { ...p, url: `${url}?moved=1` } : p)),
  }))
  a.clock.jump(3_600_000 + 1000)
  await svc.drain()
  const cards = () =>
    a!.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
      .map((f) => f.raw.card as CardT)
      .filter((c) => (c.payload as { peer_address?: unknown } | undefined)?.peer_address !== undefined)
  await Bun.sleep(t(500))
  expect(cards().map((c) => c.body)).toEqual([])
})

test('release and the count leave a job-status frame out: only the owner’s own messages are counted and sent', async () => {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  const { url } = await link(a, b, { fromCalls: 'work', toCalls: 'home' }, { fleet: true })
  const { ledger } = a.bridge.ctx.peers!
  const now = a.clock.now()
  const statusId = newPeerMessageId()
  const status = JSON.stringify({
    v: 1,
    id: statusId,
    from: 'linked',
    text: 'job status?',
    chain: 0,
    from_peer_task: false,
    sent_at: new Date(now).toISOString(),
    kind: 'fleet_status',
    jobs: [],
  })
  ledger.queueQuiet({ id: statusId, peer: 'work', at: now + 3_600_000 }, status, url)
  const next = `${url}?moved=1`
  expect(ledger.waitingElsewhere('work', next)).toBe(0)
  expect(ledger.release('work', next, now)).toBe(0)
  expect(ledger.pendingFor('work').find((r) => r.id === statusId)).toBeUndefined()
})
