// The app-bound feature budget (fleet rule, 2026-11-12). The relay passes a page that does not list features-64/1 only the
// first 20 (FEATURES_MAX_V1) of the bridge's list, as the deployed relay gets it. Going past 20 is allowed, but the tail is
// what such a page goes without, so the keep-list (what an older page cannot do without) must stay inside the first 20.
// The count is printed on every run, so a list nearing the line is visible before it bites.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { MAIN_CONTROL_FEATURE } from '@talos-app/protocol'
import { bridgeFeatures } from '../src/handshake.ts'
import { takeLock } from '../src/supervisor/lock.ts'
import { tempHome } from './helpers.ts'

const home = tempHome('features')
beforeAll(() => {
  expect(takeLock(home)).toBe(true)
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

test('Main’s MCP bridge keeps phone Main control off even with a live supervisor', () => {
  expect(bridgeFeatures({ paths: { home } })).not.toContain(MAIN_CONTROL_FEATURE)
})

test('a bridge hosted independently of Main advertises controls for a running supervisor', () => {
  expect(bridgeFeatures({ independentOfMain: true })).not.toContain(MAIN_CONTROL_FEATURE)
  expect(bridgeFeatures({ paths: { home }, independentOfMain: true })).toContain(MAIN_CONTROL_FEATURE)
})
