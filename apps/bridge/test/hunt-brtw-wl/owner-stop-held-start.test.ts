import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { WORKER_TIMING, type WorkerThread } from '@talos-app/protocol'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { cleanupHomes, live, setup, TRIP } from '../worker-lifecycle/harness.ts'

const saved = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, saved))
afterEach(cleanupHomes)

const T = (id: string): WorkerThread => ({ ...TRIP, id, cwd: `/home/alex/${id}` })

describe('owner stop on a thread whose start is held for a slot', () => {
  it('the held start does not outlive the owner’s stop', async () => {
    const x = setup({ threads: [T('a'), T('c')], maxLive: () => 1 })
    await live(x, 'a')
    x.host('a').output = x.wall() + 3600_000 // a is in its turn: every slot busy
    await x.tick()
    await x.m.start('c') // the owner's start: held for a slot
    await x.tick()
    expect(x.m.state('c')).not.toBe('starting')
    await x.m.stop('c') // the owner changes their mind: stop
    expect(x.m.state('c')).toBe('off')
    // a's turn ends; the quiet one makes room
    x.host('a').output = 0
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s + 1)
    if (x.m.state('a') === 'parking') x.host('a').exit(0)
    await x.tick()
    await x.tick()
    // the owner stopped c: it stays off, and a is not parked to make room for it
    expect(x.m.state('c')).toBe('off')
    expect(x.m.state('a')).toBe('live')
  })
})
