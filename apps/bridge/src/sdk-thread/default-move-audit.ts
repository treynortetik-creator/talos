import type { WorkerThread } from '@talos-app/protocol'
import { type Runtime, workerRuntime } from './default-runtime.ts'

type Audit = (event: string, fields?: Record<string, string>) => void

/** The supervisor records the choice when it reads it, and the move when the old engine releases the thread. */
export class DefaultMoveAudit {
  private previous?: { on: boolean; threads: Map<string, Runtime> }
  private pending = new Map<string, Runtime>()

  constructor(private audit: Audit) {}

  observe(on: boolean, list: WorkerThread[], opposite: () => WorkerThread[]) {
    const threads = new Map(list.map((t) => [t.id, workerRuntime(t)]))
    const before = this.previous
    const changed = before && before.on !== on
    const other = changed ? new Map(opposite().map((t) => [t.id, workerRuntime(t)])) : null
    let count = 0
    for (const [id, to] of threads) {
      const from = before?.threads.get(id)
      if (other && from && from !== to && other.get(id) === from) {
        count++
        this.pending.set(id, to)
      } else if (this.pending.get(id) !== to) this.pending.delete(id)
    }
    for (const id of this.pending.keys()) if (!threads.has(id)) this.pending.delete(id)
    this.previous = { on, threads }
    if (changed) this.audit('sdk_default_set', { value: on ? 'on' : 'off', threads: String(count) })
  }

  handoff: Audit = (event, fields) => {
    this.audit(event, fields)
    const to = event === 'worker_handed_to_sdk' ? 'sdk' : event === 'sdk_switched_out' ? 'cli' : null
    const thread = fields?.thread
    if (!thread || !to || this.pending.get(thread) !== to) return
    this.pending.delete(thread)
    this.audit('runtime_move', { thread, from: to === 'sdk' ? 'cli' : 'sdk', to, reason: 'sdk_default' })
  }
}
