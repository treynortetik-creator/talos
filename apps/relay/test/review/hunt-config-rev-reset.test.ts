import { FakeBridge, t } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { type RealRelay, startRealRelay } from './real-relay.ts'

vi.setConfig({ testTimeout: t(20_000) })
let r: RealRelay | null = null
afterEach(async () => {
  await r?.stop()
  r = null
})

it('a config.sync from a Mac whose config rev went back is what a newly connecting app gets', async () => {
  r = await startRealRelay()
  const o = await r.owner()
  const app = r.app(o)
  await app.connect()
  const bridge = await new FakeBridge({
    relayWs: r.wsBase,
    key: r.bridgeKey,
    verifyOwner: false,
    consume: 'manual',
  }).connect()
  const cfg = { ...(app.rec.of('ready', 'in')[0]?.agent_config as object) } as Record<string, unknown>
  // the Mac has been edited many times
  bridge.send({ type: 'config.sync', config: { ...cfg, rev: 40, timezone: 'UTC' }, rev: 40 })
  await app.expectFrame('config.sync', (x) => x.rev === 40)
  // the owner restores an older config.json while the bridge is down; the bridge starts and syncs it
  bridge.send({ type: 'config.sync', config: { ...cfg, rev: 3, timezone: 'Europe/Paris' }, rev: 3 })
  await app.expectFrame('config.sync', (x) => x.rev === 3)
  const again = r.app(o)
  await again.connect()
  const ready = again.rec.of('ready', 'in')[0]
  expect(ready?.agent_config?.timezone).toBe('Europe/Paris')
})
