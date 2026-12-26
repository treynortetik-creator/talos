// ChatGPT's sign-in on this Mac (other-agents/account.ts): Codex keeps it in a folder of ours.
import { readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { signInIn, there } from '../other-agents/account.ts'

/** Codex's own folder for Talos: its sign-in, its settings and its conversations. */
export const codexHome = (talosHome: string): string => join(talosHome, 'secrets', 'chatgpt')
/** What that folder was called before the agent had its name. */
const FORMER = 'astra-codex'

/** The sign-in in Codex's folder `dir`. */
export const codexSignIn = (dir: string) => signInIn(dir, 'auth.json')

export const signedIn = (talosHome: string) => codexSignIn(codexHome(talosHome)).read()

/**
 * The folder under its former name moves to this one, once, with the sign-in and the conversations. Codex's own list of conversations holds
 * full paths, so it stays behind: Codex makes it again from the conversations when it is not there.
 */
export function settleCodexHome(talosHome: string): void {
  const dir = codexHome(talosHome)
  try {
    const former = join(talosHome, 'secrets', FORMER)
    if (there(dir)) return
    for (const f of readdirSync(former)) if (/^state_\d+\.sqlite/.test(f)) rmSync(join(former, f), { force: true })
    renameSync(former, dir)
  } catch {
    // there is none, or another process of Talos moved it just now
  }
}
