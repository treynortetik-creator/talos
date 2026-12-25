import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { newPeerMessageId } from '@talos-app/protocol'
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
