// A thread refused folder_claimed is wakeable again once the folder it wants now is free (worker-lifecycle/worker-folder.ts): the
// conflict is looked at again each tick with admission's own holder and family rules, kept while the folder is held, and a message
// then starts the thread. These extend the two-thread claim scenario of lifecycle-basics.test.ts with a thread that was parked first;
// they are here, not there, because every scenario there is compared with a golden trace of the old engine (no trace here).
import { afterEach, describe, expect, it } from 'bun:test'
import type { WorkerThread } from '@talos-app/protocol'
import { writeWake } from '../../src/worker/files.ts'
import { cleanupHomes, setup, TRIP } from './harness.ts'
import { discardTraces } from './trace.ts'

afterEach(() => {
  discardTraces()
  cleanupHomes()
})

const OTHER_FOLDER = '/home/alex/other'
const THIRD_FOLDER = '/home/alex/third'

const pointerFor = (x: ReturnType<typeof setup>, id: string) =>
  writeWake(x.home, {
    v: 1,
    thread_id: id,
    message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
    at: new Date(x.wall()).toISOString(),
    reason: 'message',
    action: 'pointer',
  })

/** `trip` runs in its folder; `other` was parked in a folder of its own, then the owner moved it into trip's. */
async function movedIntoHeldFolder() {
  const threads: WorkerThread[] = [TRIP, { ...TRIP, id: 'other', cwd: OTHER_FOLDER }]
  const x = setup({ threads })
  await x.tick()
  await x.m.start('other')
  x.ready('other')
  await x.tick()
  await x.m.park('other')
  x.host('other').exit(0)
  await x.tick()
  expect(x.m.state('other')).toBe('parked')
  await x.m.start('trip')
  x.ready('trip')
  await x.tick()
  expect(x.m.state('trip')).toBe('live')
  const edit = (cwd: string) => x.setThreads(() => [TRIP, { ...TRIP, id: 'other', cwd }])
  edit(TRIP.cwd)
  await x.tick() // the manager sees the new folder at its next beat
  return { x, edit }
}

describe('a folder conflict follows the folder the thread wants now', () => {
  it('keeps a competing message out of the folder while the owner’s restart waits for a slot', async () => {
    let cap = 2
    const x = setup({
      threads: [TRIP, { ...TRIP, id: 'other' }, { ...TRIP, id: 'occupied', cwd: THIRD_FOLDER }],
      maxLive: () => cap,
    })
    await x.tick()
    await x.m.start('trip')
    x.ready('trip')
    await x.m.start('occupied')
    x.ready('occupied')
    await x.tick()
    await x.m.start('other')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')

    x.host('occupied').output = x.wall() + 3600_000
    x.host('trip').output = x.wall() + 3600_000
    cap = 1
    await x.tick()
    await x.m.restart('trip')
    x.host('trip').exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.events()).toContain('worker_start_held')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')

    pointerFor(x, 'other')
    await x.tick()
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
    cap = 2
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    expect(x.hosts.has('other')).toBe(false)
  })

  it('stays failed while the other thread holds the folder, then is parked with no error once it is free, and a message starts it', async () => {
    const { x } = await movedIntoHeldFolder()
    await x.m.start('other')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
    const oldPark = x.m.entry('other')?.parked_at
    await x.tick()
    await x.tick()
    expect(x.file()?.threads.other).toMatchObject({ state: 'failed', error: { code: 'folder_claimed' } })
    // the holder parks and its pane exits
    await x.m.park('trip')
    x.host('trip').exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    await x.tick()
    expect(x.m.state('other')).toBe('parked')
    expect(x.m.entry('other')?.error ?? null).toBeNull()
    expect(Date.parse(x.m.entry('other')?.parked_at ?? '')).toBeGreaterThan(Date.parse(oldPark ?? '')) // parked again now, not at its old park
    expect(x.file()?.threads.other?.state).toBe('parked')
    expect(x.file()?.threads.other?.error ?? null).toBeNull()
    pointerFor(x, 'other')
    await x.tick()
    expect(x.m.state('other')).toBe('starting')
  })
  it('a message that arrives while it is failed and the folder is free starts it at once', async () => {
    const { x } = await movedIntoHeldFolder()
    await x.m.start('other')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
    await x.m.park('trip')
    x.host('trip').exit(0)
    // the message comes in the same beat as the free folder is noticed: it is not dropped as a message to a failed thread
    pointerFor(x, 'other')
    await x.tick()
    expect(x.m.state('other')).toBe('starting')
  })
  it('a message while the folder is still held is not acted on, and the conflict stays', async () => {
    const { x } = await movedIntoHeldFolder()
    await x.m.start('other')
    pointerFor(x, 'other')
    await x.tick()
    expect(x.m.state('other')).toBe('failed')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
    expect(x.host('other').launches.length).toBe(1) // the one start before the move, never a second
  })
  it('a thread moved to a folder that is free is wakeable again', async () => {
    const { x, edit } = await movedIntoHeldFolder()
    await x.m.start('other')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
    edit(THIRD_FOLDER)
    await x.tick()
    expect(x.m.state('other')).toBe('parked')
    expect(x.file()?.threads.other?.error ?? null).toBeNull()
    pointerFor(x, 'other')
    await x.tick()
    expect(x.m.state('other')).toBe('starting')
  })
  it('a failure of another kind is left alone', async () => {
    const x = setup({ plan: () => ({ refused: { code: 'mode_escalation_denied', detail: 'wider than Main' } }) })
    await x.tick()
    await x.m.start('trip')
    await x.tick()
    await x.tick()
    expect(x.m.entry('trip')?.error?.code).toBe('mode_escalation_denied')
    expect(x.m.state('trip')).toBe('failed')
  })
})
