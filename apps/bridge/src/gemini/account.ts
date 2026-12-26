// Gemini's sign-in on this Mac (other-agents/account.ts). Google's program keeps it as a file in a folder of ours, never in the person's
// keychain, where their own Antigravity has its sign-in: one entry for every copy of the program, which it would overwrite or remove.
import { join } from 'node:path'
import { signInIn } from '../other-agents/account.ts'

/** Google's folder for Talos: the sign-in, the settings and the conversations. The person's ~/.gemini is never used. */
export const geminiHome = (talosHome: string): string => join(talosHome, 'secrets', 'gemini')
/** Where the program keeps its things in that folder: its own name for it. */
export const appData = (dir: string): string => join(dir, 'antigravity-cli')

/** The sign-in in Google's folder `dir`. */
export const googleSignIn = (dir: string) => signInIn(appData(dir), 'antigravity-oauth-token')

export const signedIn = (talosHome: string) => googleSignIn(geminiHome(talosHome)).read()
