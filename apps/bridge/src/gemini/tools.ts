// Our tool server for one Gemini thread: the one thing Google's program may start outside the lock (fence.ts). The Mac's sandbox can name a
// program but not its arguments, so what is started is a small file of ours, in a folder closed to the program and to every command. The
// arguments, the environment and the folder all stand in the file: nothing that whoever starts it says counts.
import { dirname, join } from 'node:path'
import { ensureDir, writeFileAtomic } from '../fsutil.ts'
import { real } from '../guards/rules.ts'
import type { TalosTools } from '../other-agents/agent.ts'
import { quoted } from '../other-agents/cards.ts'

/** What runs that file. No script of the Mac's own names it, so the lock can let it out for this file alone. */
export const RUNS_BY = '/bin/dash'

/** Writes the file for this thread and gives its place. `dir`: the agent's folder for Talos; the file lies beside it. */
export function toolsFile(
  dir: string,
  thread: string,
  tools: TalosTools,
  env: Record<string, string>,
  folder: string,
  agent = 'gemini',
) {
  const at = join(dirname(real(dir)), `${agent}-tools`)
  ensureDir(at)
  const file = join(at, thread)
  const vars = Object.entries({ ...env, ...tools.env }).map(([k, v]) => quoted(`${k}=${v}`))
  const words = ['/usr/bin/env', '-i', ...vars, ...[tools.command, ...tools.args].map(quoted)]
  writeFileAtomic(file, `#!${RUNS_BY}\ncd ${quoted(folder)} && exec ${words.join(' ')}\n`, 0o700)
  return file
}
