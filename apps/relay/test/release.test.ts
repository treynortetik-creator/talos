// The relay says which RELEASE it is (build-time TALOS_RELEASE, strict X.Y.Z) next to its commit `version`: /healthz,
// /api/me and the health report carry `release` only when it is set. A relay that deploys from main sets nothing.
import { routes } from '@talos-app/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './core/harness.ts'

const state = vi.hoisted(() => ({ release: undefined as string | undefined }))
vi.mock('../src/version.ts', async (orig) => {
  const real = await orig<typeof import('../src/version.ts')>()
  return {
    ...real,
    get RELEASE() {
      return state.release
    },
  }
})

describe('/healthz and the health report', () => {
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
    state.release = undefined
  })

  it('release: "0.1.8" when set; no field at all when unset', async () => {
    state.release = '0.1.8'
    relay = await startTestRelay()
    const on = (await (await fetch(`${relay.httpBase}/healthz`)).json()) as Record<string, unknown>
    expect(on.release).toBe('0.1.8')
    expect(typeof on.version).toBe('string') // `version` (the commit) is unchanged
    expect(routes.healthz.res.parse(on).release).toBe('0.1.8')
    await relay.stop()
    state.release = undefined
    relay = await startTestRelay()
    const off = (await (await fetch(`${relay.httpBase}/healthz`)).json()) as Record<string, unknown>
    expect(off).not.toHaveProperty('release')
    expect(routes.healthz.res.parse(off).release).toBeUndefined()
  })
})
