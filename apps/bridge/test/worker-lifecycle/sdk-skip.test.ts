// A thread whose runtime is `sdk` is not the pane engine's (specs/sdk-ab-thread.md Decision 1): the lifecycle never starts it and
// workers.json leaves it out. (A pane left running from before a flip is adopted and ended: sdk-switch.test.ts.) The Swift WorkerManager's twin test mirrors these (specs/sdk-thread-skip-swift.md).
import { afterEach, describe, expect, it } from 'bun:test'
import { cleanupHomes, live, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(() => {
  discardTraces()
  cleanupHomes()
})

const SDK = { ...TRIP, runtime: 'sdk' as const }
const WORK = { ...TRIP, id: 'work', cwd: '/home/alex/work' }

describe('an sdk thread beside a pane thread', () => {
  it('is never started: the ask is refused as not dedicated, no pane is made, and workers.json has no entry for it', async () => {
    const x = setup({ threads: [SDK, WORK] })
    await x.tick()
    await x.m.start('trip')
    await x.tick()
    expect(x.m.state('trip')).toBe('off')
    expect(x.hosts.get('trip')?.launches ?? []).toEqual([])
    expect(Object.keys(x.file()?.threads ?? {})).not.toContain('trip')
  })

  it('leaves the pane thread beside it alone: it starts and goes live as before', async () => {
    const x = setup({ threads: [SDK, WORK] })
    await live(x, 'work')
    expect(x.m.state('work')).toBe('live')
    expect(Object.keys(x.file()?.threads ?? {})).toEqual(['work'])
  })

  it('is a pane thread again the moment its runtime is cli (the default)', async () => {
    const x = setup({ threads: [{ ...TRIP }] })
    await live(x)
    expect(x.m.state('trip')).toBe('live')
    expect(Object.keys(x.file()?.threads ?? {})).toEqual(['trip'])
  })
})
