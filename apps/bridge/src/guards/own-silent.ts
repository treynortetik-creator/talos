// What the smaller check says when it cannot run although Bun started: nothing here loads its rules, which may be what is broken.
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** One line in the agent's window, once until the check runs again (own-check.ts takes the mark away). The words of install.ts. */
export function saySilent(args: string[]): number {
  try {
    mkdirSync(join(dirname(args[args.indexOf('--config') + 1] as string), 'check-not-running'))
    process.stdout.write(
      `${JSON.stringify({ systemMessage: "Talos's own settings aren't protected right now: the check can't run. Your agent goes on working. Restart it to repair this." })}\n`,
    )
  } catch {}
  return 0
}
