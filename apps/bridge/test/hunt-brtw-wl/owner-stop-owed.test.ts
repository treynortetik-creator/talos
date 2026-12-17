import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { PYTHON_RULES } from '../../src/supervisor/worker-hook.ts'
import { writeWake } from '../../src/worker/files.ts'
import { cleanupHomes, live, setup } from '../worker-lifecycle/harness.ts'

const saved = { ...PYTHON_RULES }
beforeEach(() => Object.assign(PYTHON_RULES, { preferredDir: null, trustedOwner: process.getuid?.() ?? 0 }))
afterEach(() => Object.assign(PYTHON_RULES, saved))
afterEach(cleanupHomes)

describe('owner stop with a message pointer still owed', () => {
  it('a session the owner stopped is not started again by the pointer it still owed', async () => {
    const x = setup()
    await live(x)
    x.host().box = 'my half-typed thought' // the owner's draft holds the pointer back
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    await x.tick()
    expect(x.host().submitted).toEqual([]) // held by the draft
    const launchesBefore = x.host().launches.length
    await x.m.stop('trip') // the owner's stop
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('off')
    await x.tick()
    await x.tick()
    // the owner's stop is the last word: nothing starts the session again
    expect(x.m.state('trip')).toBe('off')
    expect(x.host().launches.length).toBe(launchesBefore)
  })
})
