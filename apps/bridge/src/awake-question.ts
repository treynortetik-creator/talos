// The first successful schedule creation is the one place that asks, including after a restore.
import { spawnSync } from 'node:child_process'
import { desktopJsonPath, readDesktopSettings } from './app-managed.ts'
import type { BridgeContext } from './context.ts'
import { ownerHost } from './platform.ts'

const ASKED_KV = 'awake_question'
const QUESTION = 'Shall this Mac stay awake so that I can remind you?'

/** What the agent is told to do; the note says when. */
export const ASK_AWAKE = `ask once: "${QUESTION} Talos will also open when you log in." with the choices "Yes, keep it awake" and "No, let it sleep". On yes, set \`keep_awake_on_ac\` to true with \`config_propose\`, and when it says it is saved: "While it's plugged in, this Mac stays awake. Closing the lid can still put it to sleep. If macOS asks, approve Talos in System Settings → General → Login Items." If that doesn't work, tell them where it is: Settings, This Mac, General.`

// The plugged-in idle timer and the system-wide switch, independent of temporary sleep assertions.
function powerSettings(...args: string[]): string {
  return spawnSync('/usr/bin/pmset', ['-g', ...args], { encoding: 'utf8', env: {}, timeout: 500 }).stdout ?? ''
}

export function sleepDisabled(read = powerSettings): boolean {
  const ac =
    read('custom')
      .split('AC Power:')[1]
      ?.split(/^\S.*Power:/m)[0] ?? ''
  return /^\s*sleep\s+0\s*$/m.test(ac) || /^\s*SleepDisabled\s+1\s*$/im.test(read())
}

/** The claim travels with the history. Older greetings could ask in chat without writing the claim. */
export function claimAwakeQuestion(ctx: BridgeContext, read = powerSettings): boolean {
  const { store } = ctx
  if (ownerHost() !== 'mac' || store.kvGet(ASKED_KV) !== undefined) return false
  const mac = readDesktopSettings(desktopJsonPath(ctx.env.userHome))
  if (!mac) return false
  const claim = store.db.query('INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)')
  if (!claim.run(ASKED_KV, new Date(ctx.clock.now()).toISOString()).changes || mac.keepAwake || sleepDisabled(read))
    return false
  const previous = store.db.query(
    `SELECT 1 FROM messages WHERE copied_at IS NULL
       AND ((author = 'agent' AND instr(json, ?)) OR (author = 'owner' AND (instr(json, ?) OR instr(json, ?))))
       AND json_valid(json) AND json_extract(json, '$.imported') IS NULL
       AND (author = 'agent' OR json_extract(json, '$.text') IN (?, ?)) LIMIT 1`,
  )
  const answers = ['Yes, keep it awake', 'No, let it sleep']
  return !previous.get(QUESTION, ...answers, ...answers)
}
