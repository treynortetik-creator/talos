// The bridge tells the relay it can send the company spend meter's dollars (usage-spend/1) by listing it in its hello; only a relay
// that reads them answers with it in `ready`, and the usage pool strips the fields otherwise (spend-meter.test.ts).
import { expect, test } from 'bun:test'
import { ATTEST_FEATURE, READY_WIDE_FEATURE, USAGE_SPEND_FEATURE } from '@talos-app/protocol'
import { bridgeFeatures } from '../src/handshake.ts'

test('the hello lists usage-spend/1 once, always, before attest/1 which stays last', () => {
  const f = bridgeFeatures({})
  expect(f.filter((x) => x === USAGE_SPEND_FEATURE)).toHaveLength(1)
  expect(f.indexOf(USAGE_SPEND_FEATURE)).toBeGreaterThan(-1)
  expect(f.indexOf(USAGE_SPEND_FEATURE)).toBeLessThan(f.indexOf(ATTEST_FEATURE))
  expect(f.filter((x) => x !== READY_WIDE_FEATURE).at(-1)).toBe(ATTEST_FEATURE)
})
