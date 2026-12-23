// The Mac app's own features on their way to a page that is not in its window: workers.json `supervisor.app_features` (written by the Mac
// app), then `workers.status` and `ready.workers_status`. A list that cannot be read never costs the file or the frame.
import { describe, expect, it } from 'vitest'
import { readWorkersFile, WorkersStatus } from '../src/index.ts'

const AT = '2026-11-12T10:00:00.000Z'
const fileWith = (supervisor: Record<string, unknown>) =>
  readWorkersFile(JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: AT, ...supervisor }, threads: {} }))
const statusWith = (over: Record<string, unknown>) =>
  WorkersStatus.parse({
    supported: true,
    supervisor_online: true,
    threads: [],
    governor: { state: 'ok' },
    at: AT,
    ...over,
  })

describe('app_features', () => {
  it('an older Mac app or bridge that sends none: not known, and the rest reads', () => {
    expect(fileWith({})?.supervisor.app_features).toBeUndefined()
    expect(statusWith({}).app_features).toBeUndefined()
  })

  it('a value that is not a list is none, never an unreadable file or a dropped frame', () => {
    for (const app_features of ['slack-bot-token', 7, null, { a: 1 }]) {
      const f = fileWith({ app_features })
      expect(f).not.toBeNull()
      expect(f?.supervisor.app_features).toBeUndefined()
      expect(statusWith({ app_features }).app_features).toBeUndefined()
    }
  })
})
