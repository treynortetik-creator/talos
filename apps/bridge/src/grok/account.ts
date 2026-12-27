// Grok's sign-in on this Mac (other-agents/account.ts), and whether Grok is there at all. xAI's program keeps its sign-in in a folder of
// ours; the person's own ~/.grok, with its sign-in and its settings, is never used.
//
// Until xAI's terms are clear for everybody, Grok is kept back: `TALOS_APP_TRY_AGENTS=grok` in the Talos home's bridge.env, a file no session
// and no phone can change, is what switches it on for one Mac. Without it there is no card, and nobody counts as signed in.
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnvFile } from '../config.ts'
import { type SignedIn, signInIn } from '../other-agents/account.ts'

/** xAI's folder for Talos: the sign-in, the settings and the conversations. */
export const grokHome = (talosHome: string): string => join(talosHome, 'secrets', 'grok')

/** Read fresh, so it counts at once, both ways. A file that can't be read is a no. */
export function switchedOn(talosHome: string): boolean {
  try {
    const said = parseEnvFile(readFileSync(join(talosHome, 'bridge.env'), 'utf8')).TALOS_APP_TRY_AGENTS ?? ''
    return said.split(/[\s,]+/).includes('grok')
  } catch {
    return false
  }
}

/** The sign-in in xAI's folder `dir`. */
export const xaiSignIn = (dir: string) => {
  const file = signInIn(dir, 'auth.json')
  const remove = (): void => {
    rmSync(join(dir, 'auth-xai-subscription-token.json'), { force: true }) // a short-lived second one for the same account
    file.remove()
  }
  return { ...file, remove }
}

export const signedIn = (talosHome: string): SignedIn | null =>
  switchedOn(talosHome) ? xaiSignIn(grokHome(talosHome)).read() : 'out'
