// The plan an agent's own program reports (ChatGPT's does: `turn/plan/updated`), on its way to the line above the message box. The runner (the
// supervisor's process) writes the newest one of a thread to a small file; the bridge takes it on its poll and keeps it like any other plan.
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ThreadId } from '@talos-app/protocol'
import { z } from 'zod'
import { writeJsonAtomic } from '../fsutil.ts'
import { readSmallFile } from '../small-file.ts'

const DIR = 'run/own-plans'
const MAX_BYTES = 64 * 1024

/** The program gives its plan no name. */
export const OWN_PLAN_NAME = 'ChatGPT’s plan'

const OwnPlan = z.object({ at: z.number(), steps: z.array(z.object({ text: z.string(), done: z.boolean() })).max(200) })
export type OwnPlan = z.infer<typeof OwnPlan>

/** Runner side. The list is always the whole plan, so a newer one takes the place of one nobody has read yet. */
export function writeOwnPlan(home: string, thread: string, plan: OwnPlan): void {
  if (!ThreadId.safeParse(thread).success) return
  mkdirSync(join(home, DIR), { recursive: true, mode: 0o700 })
  writeJsonAtomic(join(home, DIR, `${thread}.json`), plan, 0o600)
}

/** Bridge side: every plan that came since the last look. Each is taken once; one that does not read is dropped. */
export function takeOwnPlans(home: string): { thread: string; plan: OwnPlan }[] {
  let names: string[]
  try {
    names = readdirSync(join(home, DIR))
  } catch {
    return [] // no such agent here yet
  }
  return names.flatMap((name) => {
    const thread = name.endsWith('.json') ? name.slice(0, -'.json'.length) : ''
    if (!ThreadId.safeParse(thread).success) return []
    const taken = join(home, DIR, `${thread}.taken`)
    try {
      renameSync(join(home, DIR, name), taken) // a plan written from here on is a file of its own
      const file = readSmallFile(taken, MAX_BYTES)
      rmSync(taken, { force: true })
      return file.kind === 'data' ? [{ thread, plan: OwnPlan.parse(JSON.parse(file.text)) }] : []
    } catch {
      return []
    }
  })
}
