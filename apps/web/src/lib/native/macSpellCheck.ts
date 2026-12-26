import { getShell } from './shell.ts'

/**
 * `spellCheck` for a box people paste commands into. In the Mac app, macOS rewrites quotes, dashes and dots ('x' to ‘x’,
 * --- to —), and WebKit leaves a box alone only when its spellcheck is off (#1624, #2475). Elsewhere it stays as it is.
 */
export const macSpellCheck = (): false | undefined => (getShell() ? false : undefined)
