// What proves Main's SDK asks and hooks: the live record of the supervisor's SDK host, `workers/_main/live.json`. The host writes it when it
// starts Main and removes it when Main stops or exits, so its presence means "the supervisor runs Main on the SDK now" (the owner's config
// may say anything else meanwhile). It holds a nonce for the hub's proof, and the pid of the SDK child once it is spawned, which the hook
// note holds a hook's claude against. It sits where a thread's files do, under a key that is not a thread id (thread ids begin with a
// letter), so no thread can read or replace it. The settings record the hub checks at each ask is beside it.
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ensureDir, removeFile, smallText, writeFileAtomic } from '../fsutil.ts'
import { workerDir } from '../worker/files.ts'
import { type ProjectCheck, writeProjectCheck } from '../worker/project-settings.ts'

export const MAIN_ASK_KEY = '_main'
const LIVE_FILE = 'live.json'

export type MainLive = {
  v: 1
  nonce: string
  child: number | null
  start?: string
  reportedMode?: string
  /** The mode Main runs in: the start's own until the CLI reports one, then the last that was reported or set (no-card.ts). */
  mode?: string
}

const livePath = (home: string) => join(workerDir(home, MAIN_ASK_KEY), LIVE_FILE)

/** A new nonce for this Main start; the record is written 0600 where the hub reads it. Returns the nonce. */
export function startMainLive(home: string, mode?: string): string {
  const nonce = randomBytes(24).toString('hex')
  writeMainLive(home, { v: 1, nonce, child: null, ...(mode ? { mode } : {}) })
  return nonce
}

export function writeMainLive(home: string, live: MainLive): void {
  ensureDir(join(home, 'workers'))
  ensureDir(workerDir(home, MAIN_ASK_KEY))
  writeFileAtomic(livePath(home), `${JSON.stringify(live)}\n`, 0o600)
}

/** The record, or undefined when there is none (no SDK host is running Main) or it is not that shape. */
export function readMainLive(home: string): MainLive | undefined {
  let r: { [K in keyof MainLive]?: unknown } | undefined
  try {
    const text = smallText(livePath(home), 4096, true)
    if (text === null) return undefined
    r = JSON.parse(text)
  } catch {
    return undefined
  }
  if (r?.v !== 1 || typeof r.nonce !== 'string' || r.nonce.length < 16 || r.nonce.length > 64) return undefined
  const child = r.child
  if (child !== null && !(typeof child === 'number' && Number.isInteger(child) && child > 1)) return undefined
  return {
    v: 1,
    nonce: r.nonce,
    child,
    ...(typeof r.start === 'string' ? { start: r.start } : {}),
    ...(typeof r.reportedMode === 'string' ? { reportedMode: r.reportedMode } : {}),
    ...(typeof r.mode === 'string' ? { mode: r.mode } : {}),
  }
}

export const clearMainLive = (home: string): void => removeFile(livePath(home))

/** The folders this start loads settings from, for the hub's check at every ask. */
export const writeMainAskCheck = (home: string, c: ProjectCheck): void => writeProjectCheck(home, MAIN_ASK_KEY, c)
