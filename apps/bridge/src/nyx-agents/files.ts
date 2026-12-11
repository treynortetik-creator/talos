// What the owner approved for each agent (nyx-agents.json) and what each session last showed of Nyx (nyx-agents-seen.json), both in
// the Talos home. Plain files and never config.json: an agent can change that one through a proposal card, and the supervisor, which
// plans each launch in its own process, reads these too. A thread session is fenced out of the Talos home.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../fsutil.ts'

export type Seen = { state: 'on' | 'failed' | 'pending'; why?: string; tools?: string[] }
const APPROVED = 'nyx-agents.json'
const SEEN = 'nyx-agents-seen.json'

function table<T>(path: string): Record<string, T> {
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, T>) : {}
  } catch {
    return {}
  }
}

export const approvals = (home: string) => table<{ at: number }>(join(home, APPROVED))
export const isApproved = (home: string, agent: string) => Object.hasOwn(approvals(home), agent)
export const setApproved = (home: string, agent: string, at: number | null) => {
  const all = approvals(home)
  if (at === null) delete all[agent]
  else all[agent] = { at }
  writeFileAtomic(join(home, APPROVED), JSON.stringify(all), 0o600)
}
export const clearApprovals = (home: string) => {
  writeFileAtomic(join(home, APPROVED), '{}', 0o600)
  writeFileAtomic(join(home, SEEN), '{}', 0o600)
}

export const seenAll = (home: string) => table<Seen>(join(home, SEEN))
export const setSeen = (home: string, agent: string, rec: Seen | null) => {
  const all = seenAll(home)
  if (rec === null) delete all[agent]
  else all[agent] = rec
  writeFileAtomic(join(home, SEEN), JSON.stringify(all), 0o600)
}
