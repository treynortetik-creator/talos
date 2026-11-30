// scripts/red-triage-io.ts: the files red-triage reads and the one it writes (scripts/red-triage.ts).
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The NOT RUN lines a job wrote to its .notrun file: at most 5, then a count. */
export function notRun(path: string): string[] {
  if (!existsSync(path)) return []
  const all = readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('NOT RUN: '))
  return all.length > 5 ? [...all.slice(0, 5), `... and ${all.length - 5} more`] : all
}

/**
 * The CI_WORKERS the owner's CPU window put in a runner's .env (~/.cache/talos-ci/cpu-window.sh writes it while the window is on), from
 * whichever runner has one; nothing when none does. It is the worker count CI itself runs with in the window, and the sign the window is on.
 */
export function runnerCiWorkers(home: string): string | undefined {
  for (const d of ['actions-runner', 'actions-runner-2', 'actions-runner-3']) {
    try {
      const v = readFileSync(join(home, d, '.env'), 'utf8').match(/^CI_WORKERS=(.+)$/m)?.[1]
      if (v) return v.trim()
    } catch {
      // no such runner here
    }
  }
  return undefined
}

/**
 * The report as one message in <cache>/alerts/<time>-<sha7>-triage.txt (a part file, then a link: a watcher never sees half of it). A second
 * report for the same sha in the same second is -2, -3, ...: never an overwrite. Returns the path.
 */
export function postAlert(dir: string, text: string, sha7: string, now: number): string {
  mkdirSync(dir, { recursive: true })
  const part = join(dir, `.${now}-${sha7}-triage.${process.pid}.part`)
  writeFileSync(part, text)
  try {
    for (let n = 1; ; n++) {
      const file = join(dir, `${now}-${sha7}-triage${n === 1 ? '' : `-${n}`}.txt`)
      try {
        linkSync(part, file) // refuses an existing name
        return file
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n > 99) throw e
      }
    }
  } finally {
    unlinkSync(part)
  }
}
