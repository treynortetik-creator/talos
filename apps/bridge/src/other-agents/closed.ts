// What stays closed to every agent that is not Claude, whatever lock closes it (chatgpt/fence.ts, gemini/fence.ts): the places with keys,
// sign-ins and Talos's own data, and what a later session in the thread's folder would run.
import { basename, join, sep } from 'node:path'
import { SIGN_IN_FILE } from '../guards/key-files.ts'
import { folderDenyWrite } from '../guards/os-sandbox-folder.ts'
import { real } from '../guards/rules.ts'

/** Under the person's home: keys, sign-ins (of programs, packages and browsers), and the folders of Claude Code and of their own Codex. */
const CLOSED_IN_HOME = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.password-store',
  '.netrc',
  '.config/talos',
  '.config/gh',
  '.config/gcloud',
  '.codex',
  '.grok',
  '.claude',
  '.claude.json',
  '.config/op',
  '.config/pip',
  '.config/git/credentials',
  '.yarnrc',
  '.gem/credentials',
  '.bundle/config',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.composer/auth.json',
  '.m2/settings.xml',
  '.gradle/gradle.properties',
  '.terraform.d',
  'Library/Keychains',
  'Library/Cookies',
  'Library/HTTPStorages',
  'Library/WebKit',
  'Library/Safari',
  'Library/Containers/com.apple.Safari',
  ...[
    ...['Google', 'Chromium', 'BraveSoftware', 'Microsoft Edge', 'Firefox', 'Arc', 'Vivaldi', 'Orion', 'zen'],
    ...['com.operasoftware.Opera', 'com.operasoftware.OperaGX', '1Password', 'Bitwarden'],
  ].map((n) => `Library/Application Support/${n}`),
]
/** The closed places, by the name they have and by where a link in it leads. The Talos home is closed whole. */
export function closedPlaces(login: Record<string, string>, talosHome: string): string[] {
  const all = [
    talosHome,
    ...CLOSED_IN_HOME.map((n) => join(login.HOME ?? '', n)),
    '/Library/Keychains',
    ...[login.CLAUDE_CONFIG_DIR, login.CODEX_HOME].filter((p): p is string => !!p),
  ]
  return [...new Set(all.flatMap((p) => [p, real(p)]))]
}

/** Is `a` the place `b` or in it? Compared without case, as macOS disks are. */
export const under = (a: string, b: string): boolean =>
  `${a}${sep}`.toLowerCase().startsWith(b === sep ? sep : `${b}${sep}`.toLowerCase())

/** What a later Claude session in this folder would run, and its history: changed only with the owner's yes (`.env` files are closed whole). */
export const guardedIn = (folder: string): string[] => [
  ...['.git', '.codex', '.agents'].map((n) => join(real(folder), n)),
  ...folderDenyWrite(real(folder)).filter((p) => !basename(p).startsWith('.env')),
]

/**
 * A folder such an agent gets no work in: one inside a closed place, which it would open again (its narrower rule wins), and the home
 * folder or one above it, which is everything the person has.
 */
export function folderClosed(folder: string, closed: readonly string[], home: string): boolean {
  const at = real(folder)
  return [home, real(home)].some((h) => under(h, at)) || closed.some((c) => under(at, c))
}

/** Is this place one with keys, by its name or by where a link in it leads? Asked before any card: a yes does not open it. */
export const placeClosed = (path: string, closed: readonly string[]): boolean =>
  [path, real(path)].some(
    (p) => closed.some((c) => under(p, c)) || p.split(sep).some((n) => /^\.env/i.test(n) || SIGN_IN_FILE.test(n)),
  )
