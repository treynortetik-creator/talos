import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { WorkerPlan, WorkerPlanRequest, WorkerThread } from '@talos-app/protocol'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { UPDATE_RELEASE_POLL_S } from '../../src/worker-lifecycle/update-restart.ts'
import { cleanupHomes, live, setup, TRIP } from '../worker-lifecycle/harness.ts'

const saved = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, saved))
afterEach(cleanupHomes)

const H = (c: string) => `sha256:${c.repeat(64)}`
const T: WorkerThread = { ...TRIP, id: 'trip', name: 'Trip', cwd: '/home/alex/trip', idleParkMin: 24 * 60 }

describe('update restart overtaken by the owner stop', () => {
  it('the owner stopping a thread during its update restart is not reported as "failed"', async () => {
    const spec = { v: H('a') }
    const rel = { v: 'r1' }
    const x = setup({
      plan: (p: WorkerPlanRequest): WorkerPlan => ({
        launch: {
          session: `t-${p.thread.id}`,
          argv: ['claude'],
          cwd: p.thread.cwd,
          env: { TALOS_APP_WORKER_NONCE: p.nonce },
        },
        settingsJSON: '{}',
        cwd: p.thread.cwd,
        specHash: spec.v,
      }),
      saved: () => true,
      threads: [T],
      maxLive: () => 3,
      updates: { release: () => rel.v },
    })
    await live(x)
    spec.v = H('b')
    rel.v = 'r2'
    await x.tick(UPDATE_RELEASE_POLL_S)
    expect(x.m.state('trip')).toBe('parking') // the update restart is under way
    await x.m.stop('trip') // the owner's stop, while it parks for the update
    x.host('trip').exit(0)
    await x.tick()
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(x.m.state('trip')).toBe('off')
    const lines = x.posts.filter(([t]) => t === 'general').map(([, l]) => l)
    // nothing failed: the owner stopped it
    expect(lines.join('\n')).not.toContain('failed')
  })
})
