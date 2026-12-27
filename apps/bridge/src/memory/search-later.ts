// A new agent's meaning search (its Python, packages and model, about 230 MB) is not part of the setup: the kit leaves
// `.index/.search-later` in the agent folder, and this starts kit/scripts/memory/refresh-index.sh once the agent has given its first
// answer. The script does the rest: not on battery, one try an hour, one at a time, and it removes the mark when the search is there.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_DIR } from '../version.ts'

const LOOK_MS = 60_000
/** Between two starts while the mark stays: on battery the script ends at once, so this is how soon it notices the charger. */
const AGAIN_MS = 5 * 60_000

/** Only what the script needs of the bridge's environment: no key of Talos's. */
const PASS =
  /^(HOME|USER|LOGNAME|PATH|LANG|LC_ALL|TMPDIR|XDG_\w+_HOME|CHRONOS_CONFIG|TALOS_PYTHON|TALOS_VENDOR_DIR|(https?|no)_proxy)$/i

type SearchLater = {
  agentDir: string
  answered: () => boolean
  now: () => number
}

/** In a session of its own, never waited for: a bridge that restarts does not cut a download short. */
function startScript(script: string, env: Record<string, string>) {
  const child = spawn('/bin/bash', [script, '--fetch'], { env, stdio: 'ignore', detached: true })
  child.on('error', () => {})
  child.unref()
}

/** One look: starts the script when the mark is there and the agent has answered. */
function searchLaterLook(o: SearchLater): () => void {
  let next = 0
  return () => {
    if (o.now() < next || !existsSync(join(o.agentDir, '.index', '.search-later')) || !o.answered()) return
    next = o.now() + AGAIN_MS
    const env: Record<string, string> = { CLAUDE_PROJECT_DIR: o.agentDir }
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && PASS.test(k)) env[k] = v
    startScript(join(REPO_DIR, 'kit', 'scripts', 'memory', 'refresh-index.sh'), env)
  }
}

export function installSearchLater(o: SearchLater): () => void {
  const timer = setInterval(searchLaterLook(o), LOOK_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}
