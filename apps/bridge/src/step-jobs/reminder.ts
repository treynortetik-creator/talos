// The owner sees an agent's plan above the message box, so it has to be true. An agent that ends its turn with an open plan is reminded of
// it, once for each state of the list, by the host at the turn's end (reply-debt-turn.ts). It reads the saved list only: the bridge writes it.
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { threadSessionMode } from '@talos-app/protocol'
import { readJsonFile } from '../fsutil.ts'
import { OWN_PLAN_NAME } from './own-plan.ts'

const REMINDER = 'Talos: your turn ended with a plan still open'
/** The line below: what an agent says to it is not for the owner. */
export const isPlanReminder = (text: string): boolean => text.startsWith(REMINDER)

type Open = { id: string; thread_id: string; name: string; steps: string; changed_at: number; waiting: number }
type Config = Parameters<typeof threadSessionMode>[0]

/** Keep a reminder across a hold, a pending card or a failed read. Only a closed plan can be forgotten. */
function openPlans(home: string): Open[] | undefined {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    return db
      .query<Open, []>(
        `SELECT id, thread_id, name, steps, changed_at, held OR EXISTS (
           SELECT 1 FROM cards c WHERE c.thread_id=j.thread_id AND c.state='pending') AS waiting
         FROM step_jobs j WHERE state='open' ORDER BY started_at`,
      )
      .all()
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

/** "Plan the trip" says step 3 of 6 ("Book the train"). */
function stands(j: Open): string {
  const steps = JSON.parse(j.steps) as { text: string; result?: string }[]
  const at = steps.filter((s) => s.result !== undefined).length
  return `"${j.name}" (thread ${j.thread_id}) says step ${at + 1} of ${steps.length}: "${steps[at]?.text ?? ''}"`
}

export type PlanLook = {
  home: string
  /** `main`, or the dedicated thread's id. */
  session: string
  /** Whether something the agent started since then still runs: the plan is then not judged yet. */
  runs: (since: number) => boolean
  /** Types the line into the session as its own turn; false: it could not be. */
  type: (line: string) => boolean
}

/** One for each session: it knows what it has reminded of. */
export class PlanReminder {
  private readonly told = new Map<string, string>()
  /** The turn that ends next was started by the reminder: it gets no other, so an agent is never driven from step to step. */
  private own = false

  /** Every turn's end; `real`: it ended by itself with nothing else to come. True when the reminder was typed. */
  turnEnded(real: boolean, look: PlanLook): boolean {
    const own = this.own
    this.own = false
    if (own || !real) return false
    const all = openPlans(look.home)
    if (!all) return false
    if (this.told.size) {
      const open = new Set(all.map((j) => j.id))
      for (const id of this.told.keys()) if (!open.has(id)) this.told.delete(id)
    }
    if (all.length === 0) return false
    const config = readJsonFile<Config>(join(look.home, 'config.json'))
    if (!Array.isArray(config?.threads)) return false
    try {
      const due = all.filter((j) => {
        if (j.waiting) return false
        const t = config.threads.find((x) => x.id === j.thread_id)
        if (!t || t.archived === true) return false
        const dedicated = threadSessionMode(config, j.thread_id) === 'dedicated'
        if (look.session === 'main' ? dedicated : j.thread_id !== look.session) return false
        return this.told.get(j.id) !== j.steps && !look.runs(j.changed_at)
      })
      if (due.length === 0) return false
      const own = due.some((j) => j.name === OWN_PLAN_NAME)
        ? ' Without that tool, with `update_plan`: mark each finished step, and take out what will not be done.'
        : ''
      const line = `${REMINDER}: ${due.map(stands).join('; ')}. The owner sees it above the message box, so it must be true. With \`job_steps\`: \`done\` for each step that is finished, \`steps\` if the plan changed, \`end\` if the rest will not be done.${own} If you wait for the owner, a time or a helper, leave it as it is. Send the owner no message about this, and start nothing new because of it.`
      for (const j of due) this.told.set(j.id, j.steps)
      this.own = true
      if (look.type(line)) return true
      this.own = false
      for (const j of due) this.told.delete(j.id)
      return false
    } catch {
      return false // a config or a list that reads in no known way
    }
  }
}
