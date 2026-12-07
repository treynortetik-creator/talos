import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { type GroupBounds, stopGroup } from './group.ts'
import type { SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { storedOf } from './runner-util.ts'
import { spawnDetached } from './spawn.ts'

/** The group of the child is ended (SIGTERM, then SIGKILL) and proved gone: true when it is (or there is none). Every caller shares one end. */
export function reapChild(rec: Rec, p: SdkThreadPort, bounds: GroupBounds, graceMs = 0): Promise<boolean> {
  const c = rec.child
  if (!c) return Promise.resolve(true)
  // shared by the callers that wait for it; a group still alive after SIGKILL is not remembered, so the next ask (each tick) signals it again
  rec.reaping ??= stopGroup(c.pid, c.start, bounds, p.proc, graceMs).then((r) => {
    if (r === 'alive') rec.reaping = null
    return r !== 'alive'
  })
  return rec.reaping
}

/** The SDK's spawn hook for one start: the child is detached (its own group), and its pid and start time are in the file before it runs. */
export function spawnChild(rec: Rec, o: SpawnOptions, p: SdkThreadPort, bounds: GroupBounds): SpawnedProcess {
  let recorded = false
  const s = spawnDetached(o, {
    termMs: bounds.termMs,
    ...p.proc,
    audit: (event, fields) => p.audit(event, { ...fields, thread: rec.id }),
    reportCleanupProblem: (text) => void p.post(rec.id, text).catch(() => undefined),
    allowLaunch: () => recorded,
  })
  if (s.pid === null) return s.proc // the spawn failed: the SDK reports it
  const pid = s.pid
  if (s.start === null) {
    s.proc.kill('SIGKILL')
    throw new Error('the session ended as it started')
  }
  rec.child = { pid, start: s.start }
  rec.reaping = null
  rec.entry = { ...rec.entry, pane_pid: pid }
  if (!p.store.save(rec.id, storedOf(rec))) {
    // failStart awaits the verified group stop with this identity still attached.
    void reapChild(rec, p, bounds)
    throw new Error('the session could not be recorded')
  }
  recorded = true
  return s.proc
}
