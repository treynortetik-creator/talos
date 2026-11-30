// What the sign-in card may show and take (signin-card.ts has the card and its files). Split off so dialog-card.ts, which
// signin-card.ts builds on, can use the link rule too.
import { INVISIBLE_OR_BIDI } from './permission.ts'

/**
 * In a bridge's `ready.features`: this relay ships a web build with the sign-in card's code box. Only then does the bridge's
 * supervisor start a login on its own. (`presence.features` cannot say this: it is what the bridge can do, told to the app.)
 */
export const SIGNIN_CARD_FEATURE = 'signin-card/1'

/**
 * Claude Code's own sign-in pages, each as exact host and path: 2.1.332 prints the claude.com and platform.claude.com ones;
 * older versions printed the other two. A whole host is not enough: some of Claude's hosts serve pages anyone can publish.
 */
export const SIGNIN_PAGES = [
  'claude.ai/oauth/authorize',
  'claude.com/cai/oauth/authorize',
  'platform.claude.com/oauth/authorize',
  'console.anthropic.com/oauth/authorize',
] as const
export const SIGNIN_URL_MAX = 2000
/** Longest sign-in code taken. A real one is under 200 characters. */
export const SIGNIN_CODE_MAX = 512

/** An https link to one of SIGNIN_PAGES, with no user, password or port. The query is the login's own. */
export function signInUrlAllowed(s: string): boolean {
  if (s.length > SIGNIN_URL_MAX) return false
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return false
  const page = `${u.hostname}${u.pathname}`
  return SIGNIN_PAGES.some((p) => p === page)
}

/**
 * The code as it may be typed into the login: trimmed, one run of printable characters (no space, no control, hidden or
 * direction-changing character, so no other key can ride along), at most SIGNIN_CODE_MAX. Null when it is not that.
 */
export function cleanSignInCode(code: string): string | null {
  const t = code.trim()
  if (t.length === 0 || t.length > SIGNIN_CODE_MAX) return null
  if (/\s/u.test(t) || new RegExp(INVISIBLE_OR_BIDI.source, 'u').test(t)) return null
  return t
}
