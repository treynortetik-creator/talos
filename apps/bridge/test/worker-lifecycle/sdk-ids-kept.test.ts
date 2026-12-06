// The pane engine's list of the SDK runner's threads (port.ts depsOf) survives a config.json that cannot be read for a moment: the last
// known set is kept, so a message owed to a thread that was flipped to sdk is not dropped by reviveOwed in that gap.
import { describe, expect, it } from 'bun:test'
import type { WorkerPort, WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD } from '@talos-app/testkit'
import { depsOf } from '../../src/worker-lifecycle/port.ts'

const sdkThread: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }
const paneThread: WorkerThread = { ...FAKE_THREAD, id: 'work', cwd: '/home/alex/work' }

function deps(read: () => WorkerThread[] | null) {
  const port = {
    panes: {},
    config: { threads: read, supervisorPid: 1 },
    launch: {},
    platform: { home: '/h' },
  } as unknown as WorkerPort
  return depsOf(port, { now: () => 0 }, { publish: undefined, event: undefined })
}

describe('the pane engine’s list of sdk threads', () => {
  it('keeps the last known set while config.json cannot be read, and follows the next good list', () => {
    let now: WorkerThread[] | null = [sdkThread, paneThread]
    const d = deps(() => now)
    expect(d.threads()?.map((t) => t.id)).toEqual(['work'])
    expect([...(d.sdkThreadIds?.() ?? [])]).toEqual(['trip'])
    now = null // the file is torn for a moment
    expect(d.threads()).toBeNull()
    expect([...(d.sdkThreadIds?.() ?? [])]).toEqual(['trip']) // not reset to empty
    now = [paneThread] // the thread went back to cli
    d.threads()
    expect([...(d.sdkThreadIds?.() ?? [])]).toEqual([])
  })
})
