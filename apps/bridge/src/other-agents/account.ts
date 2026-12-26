// Is somebody signed in to an agent on this Mac? Its program keeps the sign-in as a file in a folder of ours, inside the one folder of the
// Talos home that no session may read or write (guards/rules.ts, `secrets`). Only Settings starts or ends one (signin.ts), for the owner's
// signed device. Every process of Talos reads the answer here, from the files, fresh; what the sign-in holds is never read.
import { lstatSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** `in`, `out`, `ended` (there was one, and the agent's company refused it); null: it cannot be read. */
export type SignedIn = 'in' | 'out' | 'ended'

/** Is it there? Only "no such file" is a no. */
export function there(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

/** The sign-in the program keeps as `file` in its folder `dir`. */
export function signInIn(dir: string, file: string) {
  const own = join(dir, file)
  /** Beside the sign-in: it is no longer taken. A new sign-in removes the mark. */
  const ended = join(dir, 'talos-sign-in-ended')
  const forgetEnded = (): void => rmSync(ended, { force: true })
  return {
    read(): SignedIn | null {
      try {
        if (!there(own)) return 'out'
        return there(ended) ? 'ended' : 'in'
      } catch {
        return null
      }
    },
    noteEnded(): void {
      try {
        if (there(own)) writeFileSync(ended, '', { mode: 0o600 })
      } catch {
        // it stays "signed in"; the next message is refused again and says so
      }
    },
    /** A new sign-in counts. */
    forgetEnded,
    /** Nothing of the sign-in stays on this Mac; the conversations do. */
    remove(): void {
      rmSync(own, { force: true })
      forgetEnded()
    },
  }
}
