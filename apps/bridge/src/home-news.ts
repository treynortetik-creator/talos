// What the watch of the Talos home folder asks before the bridge makes a pass over the shared files (bridge.ts pokePoll). Some files
// are written there around the clock with nothing new in them; a pass for each would be most of what an idle bridge does.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_RESTART_CHECK_FILE } from '@talos-app/protocol'
import { fileStamp } from './fsutil.ts'
import { MAIN_AGENTS_FILE, MAIN_APP_PANE_FILE, MAIN_LIVE_FILE } from './main-wake.ts'

const WRITTEN_AT = /"at"\s*:\s*("[^"]*"|\d+(\.\d+)?)/g
/** Files that are written again only to say their writer lives, and the stamp that says it: they are compared without it. */
const BEATS = new Map<string, RegExp>([
  ['workers.json', /"heartbeat_at"\s*:\s*"[^"]*"/], // the Mac app, every 5 s
  [MAIN_RESTART_CHECK_FILE, WRITTEN_AT], // the supervisor, every 5 s; a new `last` differs in more than its `at`
  [MAIN_AGENTS_FILE, WRITTEN_AT], // the supervisor, every 5 s
  [MAIN_LIVE_FILE, WRITTEN_AT], // the supervisor, every 30 s
  [MAIN_APP_PANE_FILE, WRITTEN_AT], // the Mac app, every 30 s
])
/** Never news: the bridge's own status, the folder run/ (its files count one by one), and two folders a pass takes nothing new from. */
const NOT_NEWS = new Set(['status.json', 'run', 'sdk-host', 'auto-update'])

const listed = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

const lookAt = (path: string, stamp: RegExp | undefined): string => {
  if (!stamp) return fileStamp(path)
  try {
    return readFileSync(path, 'utf8').replace(stamp, '')
  } catch {
    return '' // gone since the listing
  }
}

/**
 * Call it at each event; `sure` when the event itself is news (another folder's, config.json's). It answers with the check to run once
 * the events pause: is there anything new since the last check? A `sure` event counts until a check has run, however many others follow.
 * The files are compared, not the names in the events: Bun can drop one of two events that come together. The files in run/ count one
 * by one, since what Main does right now reaches the phone from there.
 */
export function homeNews(home: string): (sure: boolean) => () => boolean {
  let seen = ''
  let due = false
  const check = () => {
    let now = ''
    for (const name of [...listed(home), ...listed(join(home, 'run')).map((f) => `run/${f}`)]) {
      if (NOT_NEWS.has(name) || name.endsWith('.tmp')) continue
      now += `${name} ${lookAt(join(home, name), BEATS.get(name))}\n`
    }
    const news = due || now !== seen
    seen = now
    due = false
    return news
  }
  return (sure) => {
    due ||= sure
    return check
  }
}
