import { afterAll, beforeAll, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import * as protocol from '@talos-app/protocol'
import { uncappedReadyFeatures } from '../../relay/src/core/hub-ready.ts'
import { bridgeFeatures } from '../src/handshake.ts'
import { takeLock } from '../src/supervisor/lock.ts'
import { tempHome } from './helpers.ts'

const home = tempHome('features')
beforeAll(() => expect(takeLock(home)).toBe(true))
afterAll(() => rmSync(home, { recursive: true, force: true }))

test('phone control needs both an independent bridge and a running supervisor', () => {
  expect(bridgeFeatures({ paths: { home } })).not.toContain(protocol.MAIN_CONTROL_FEATURE)
  expect(bridgeFeatures({ independentOfMain: true })).not.toContain(protocol.MAIN_CONTROL_FEATURE)
  expect(bridgeFeatures({ paths: { home }, independentOfMain: true })).toContain(protocol.MAIN_CONTROL_FEATURE)
})

test('the full bridge list leaves eight slots and keeps every feature through a relay rollback', () => {
  const on = { available: true, mainAvailable: true, canType: true, canShell: true }
  const config = { subthreadsSupported: () => true, projectsSupported: () => true }
  const services = { config, paths: { home }, independentOfMain: true }
  const all = bridgeFeatures(new Proxy(services, { get: (obj, k) => Reflect.get(obj, k) ?? on }))
  expect(bridgeFeatures({})).toEqual(expect.arrayContaining([...protocol.IMPLIED_2_BRIDGE_FEATURES]))
  const relay = protocol.readyFeaturesFor(uncappedReadyFeatures(), all, false)
  expect(protocol.helloFeatures(bridgeFeatures({}), relay)).not.toContain(protocol.FEATURES_IMPLIED_3_FEATURE)
  const hello = protocol.helloFeatures(all, relay)
  expect(hello.length).toBeLessThanOrEqual(protocol.FEATURES_MAX - 8)
  expect(hello).toContain(protocol.READY_WIDE_FEATURE)
  expect(all.filter((f) => !protocol.bridgeHasFeature(hello, f))).toEqual([])
  const older = relay.filter((f) => f !== protocol.FEATURES_IMPLIED_3_FEATURE)
  expect(protocol.helloNeedsResend(all, hello, older)).toBe(true)
  const fallback = protocol.helloFeatures(all, older)
  expect(all.filter((f) => !protocol.bridgeHasFeature(fallback, f))).toEqual([])
  expect(protocol.helloNeedsResend(all, fallback, relay)).toBe(false)
})
