// A card Approve signed by the phone's Swift code (TalosPushCore ActDeviceTests, with the throwaway key in the vectors)
// passes the same chain the relay and the Mac run. Regenerate after new vectors:
// TALOS_WRITE_SWIFT_WIRE=1 swift test --filter ActDeviceTests (in apps/mobile/ios/TalosPushCore).
import { describe, expect, it } from 'vitest'
import wire from '../fixtures/act-device/swift-wire.json' with { type: 'json' }
import V from '../fixtures/act-device/vectors.json' with { type: 'json' }
import { checkNativeAct } from '../src/index.ts'

describe('a frame signed in Swift', () => {
  it('is accepted', async () => {
    const r = await checkNativeAct(wire, V.device_pub as never, Date.parse(V.now))
    expect(r.ok && r.act.a).toBe('approve')
    expect(r.ok && r.cert?.act_pub).toBe(V.act_pub)
  })
})
