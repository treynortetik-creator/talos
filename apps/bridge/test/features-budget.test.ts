// The bridge's feature list: what it advertises, and that it fits.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { FEATURES_MAX, helloFeatures, IMPLIED_2_BRIDGE_FEATURES, MAIN_CONTROL_FEATURE } from '@talos-app/protocol'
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

test('with every option on, the list still has room: at 64 features something is cut and the Mac goes without it', () => {
  const on = { available: true, mainAvailable: true, canType: true, canShell: true }
  const config = { subthreadsSupported: () => true, projectsSupported: () => true }
  const every = new Proxy(
    {},
    { get: (_, k) => ({ config, paths: { home }, independentOfMain: true })[k as string] ?? on },
  )
  const all = bridgeFeatures(every)
  expect(bridgeFeatures({})).toEqual(expect.arrayContaining([...IMPLIED_2_BRIDGE_FEATURES])) // the marker claims them all
  const hello = helloFeatures(all, ['features-64/1', 'features-implied/1', 'features-implied/2'])
  // over this: fold more features only the relay reads into a marker (features-cap.ts)
  expect(hello.length).toBeLessThanOrEqual(FEATURES_MAX - 2)
})
