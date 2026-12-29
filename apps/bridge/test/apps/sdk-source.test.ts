// gate-reads: apps/bridge/src/*
import { expect, it } from 'bun:test'
import { buildScanOptions } from '../../src/apps/sdk-source.ts'

it('scanning cannot trigger hooks in a live session', () => {
  const o = buildScanOptions({
    agentDir: '/agent',
    claudePath: '/usr/local/bin/claude',
    env: { TALOS_APP_BRIDGE: '1' },
    excludePlugins: [],
  })
  expect(o.settings).toMatchObject({ disableAllHooks: true })
  expect(o.env).not.toHaveProperty('TALOS_APP_BRIDGE')
})
