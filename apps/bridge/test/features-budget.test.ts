import { expect, test } from 'bun:test'
import * as protocol from '@talos-app/protocol'
import { uncappedReadyFeatures } from '../../relay/src/core/hub-ready.ts'
import { bridgeFeatures } from '../src/handshake.ts'
import { tempHome } from './helpers.ts'

test('the full bridge list keeps every feature through a relay rollback', () => {
  const on = { available: true, mainAvailable: true, canType: true, canShell: true }
  const config = { subthreadsSupported: () => true, projectsSupported: () => true }
  const services = { config, paths: { home: tempHome() }, independentOfMain: true }
  const all = bridgeFeatures(new Proxy(services, { get: (obj, k) => Reflect.get(obj, k) ?? on }))
  const relay = protocol.readyFeaturesFor(uncappedReadyFeatures(), all, false)
  const hello = protocol.helloFeatures(all, relay)
  expect(all.filter((f) => !protocol.bridgeHasFeature(hello, f))).toEqual([])
  const older = relay.filter((f) => f !== protocol.FEATURES_IMPLIED_3_FEATURE)
  expect(protocol.helloNeedsResend(all, hello, older)).toBe(true)
  const fallback = protocol.helloFeatures(all, older)
  expect(all.filter((f) => !protocol.bridgeHasFeature(fallback, f))).toEqual([])
  expect(protocol.helloNeedsResend(all, fallback, relay)).toBe(false)
})
