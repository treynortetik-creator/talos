// The port's host part is the shared contract's own type (packages/protocol/src/sdk-host.ts). The trace's lines as SdkTraceItem are in
// trace-v2.test.ts.
import { describe, expect, it } from 'bun:test'
import type { SdkHostPort } from '@talos-app/protocol'
import type { SdkThreadPort } from '../../src/sdk-thread/port.ts'
import { hostPart } from './host-part.ts'

describe('SdkThreadPort extends the host port', () => {
  it('is assignable to SdkHostPort whole (the compiler checks it), with loginEnv and plan inherited', () => {
    const asHost = (p: SdkThreadPort): SdkHostPort => p
    const fake = {
      ...hostPart(),
      loginEnv: () => ({ PATH: '/usr/bin' }),
      plan: () => ({ refused: { code: 'x', detail: 'y' } }),
    }
    expect(typeof asHost).toBe('function')
    expect(fake.sealOk()).toBe(true)
    // the members are the contract's own: a port that renames one stops compiling
    const keys: Array<keyof SdkHostPort> = ['claudePath', 'loginEnv', 'homePaths', 'sealOk', 'plan', 'post', 'audit']
    expect(keys).toHaveLength(7)
  })
})
