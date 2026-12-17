// A permission-mode consent card that never reached the relay must not use up the 6-per-hour budget.
// gate-reads: apps/bridge/src/*
import { expect, it } from 'bun:test'
import { CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { PERMISSION_MAX_PER_HOUR, PERMISSION_MODE_TEXT, PermissionModeConsent } from '../src/permission-mode.ts'

it('a consent card that never reached the relay does not use up the hourly budget', async () => {
  const kv = new Map<string, string>()
  const rows = new Map<string, { state: string }>()
  let relayUp = false
  let sent = 0
  const ctx = {
    worker: false,
    mode: 'live',
    env: {},
    clock: { now: () => 1_800_000_000_000 },
    store: {
      kvGet: (k: string) => kv.get(k),
      kvSet: (k: string, v: string) => void kv.set(k, v),
      kvDelete: (k: string) => void kv.delete(k),
    },
    ledger: {
      get: (id: string) => rows.get(id),
      create: (c: { id: string }) => void rows.set(c.id, { state: 'pending' }),
      expire: (id: string) => void rows.set(id, { state: 'expired' }),
    },
    transport: {
      sendDurable: async () => {
        if (!relayUp) throw new Error('relay unreachable')
        sent++
      },
    },
    expiry: { sync() {}, cancel() {} },
    log: { info() {}, warn() {} },
  }
  const pmc = new PermissionModeConsent(ctx as never)
  pmc.setRelayFeatures([CONFIG_PROPOSE_FEATURE])
  for (let i = 0; i < PERMISSION_MAX_PER_HOUR; i++) {
    const r = await pmc.ask('auto', 't1')
    expect(r.text).toContain('could not be sent')
  }
  relayUp = true
  const r = await pmc.ask('auto', 't1')
  expect(r.text).not.toBe(PERMISSION_MODE_TEXT.cantAsk(PERMISSION_MODE_TEXT.busy))
  expect(sent).toBe(1)
})
