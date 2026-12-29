import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { newFleetJobId } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import type { Bridge } from '../../src/bridge.ts'
import { closeAll, fleetLink, LONG, machine } from './fleet-helpers.ts'
import { deliver, type Install } from './helpers.ts'

setDefaultTimeout(t(60_000))
afterEach(closeAll)

describe('a sent job is followed to its answer', () => {
  test(
    'fleet_status is for the fleet lead only, and a thread without the mark is refused',
    async () => {
      const A = await machine({ sessions: ['trip', 'garden'] })
      const r = await (A.sessions.garden as Bridge).callTool('fleet_status', {})
      expect(r.isError).toBe(true)
    },
    LONG,
  )

  test(
    'a status request for a job this machine never held is answered unknown; over a link not marked fleet it is not answered at all',
    async () => {
      const A = await machine({})
      const B = await machine({})
      await fleetLink(A.h, B.h, { a: 'alpha', b: 'beta' }) // B calls A `alpha`
      const reports = (h: Install) =>
        h.bridge.ctx.store.db.query("SELECT body FROM peer_outbox WHERE body LIKE '%job_states%'").all() as Array<{
          body: string
        }>
      await deliver(B.h, 'alpha', {
        kind: 'fleet_status',
        jobs: [newFleetJobId()],
        text: 'job status?',
        label: undefined,
      })
      await waitFor(() => reports(B.h).length === 1, t(8000), 'the report was queued')
      expect(reports(B.h)[0]?.body).toContain('"state":"unknown"')
      // the owner unmarks the link on B: the same request now gets nothing
      B.h.bridge.ctx.config.update((c) => ({ ...c, peers: c.peers.map((p) => ({ ...p, fleet: undefined })) }))
      await deliver(B.h, 'alpha', {
        kind: 'fleet_status',
        jobs: [newFleetJobId()],
        text: 'job status?',
        label: undefined,
      })
      expect(reports(B.h)).toHaveLength(1)
    },
    LONG,
  )
})
