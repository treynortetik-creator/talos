// The TS twin of apps/chronos/launchd-guard.sh (#2077): a real launchctl or systemctl runs only for the user's own home, so a test's
// pretend HOME never loads into, or removes from, a real login session. Callers ask it only when no runner was injected.
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'

/**
 * True when `home` and this user's home from the user database are both readable and are different folders (compared as files, so
 * a link or another spelling of the same folder is never refused). Anything unreadable is false: it fails open, as the shell guard does.
 */
export function notOwnHome(home: string, real: string = passwdHome() ?? ''): boolean {
  if (real === '' || home === '') return false
  try {
    const a = statSync(home)
    const b = statSync(real)
    if (!a.isDirectory() || !b.isDirectory()) return false
    return a.dev !== b.dev || a.ino !== b.ino
  } catch {
    return false
  }
}

/**
 * The account's home from the password database, read so that $HOME cannot change it: under Bun, os.userInfo().homedir and
 * os.homedir() follow $HOME (Fable on 2beef7b0, confirmed by a run). Linux: this uid's line in /etc/passwd, else
 * `/usr/bin/getent passwd <uid>` (an LDAP or sssd account); macOS: `/usr/bin/id -P`. Absolute paths and an empty environment, so
 * a program planted on PATH cannot answer. Null when it can't be read: the CLI's own callers (talos.ts) then refuse (fail closed); notOwnHome fails open, as launchd-guard.sh does.
 */
export function passwdHome(): string | null {
  const uid = process.getuid?.()
  if (uid === undefined) return null
  const field = (line: string | undefined, i: number): string | null => {
    const f = (line ?? '').trim().split(':')
    return f[i] ? (f[i] as string) : null
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('/usr/bin/id', ['-P'], { encoding: 'utf8', env: {} })
    return r.status === 0 ? field(r.stdout, 8) : null
  }
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split('\n'))
      if (line.split(':')[2] === String(uid)) return field(line, 5)
  } catch {
    // no readable /etc/passwd: ask the name service
  }
  const r = spawnSync('/usr/bin/getent', ['passwd', String(uid)], { encoding: 'utf8', env: {} })
  return r.status === 0 ? field(r.stdout, 5) : null
}

/** What a LaunchAgent command says when it refuses: the HOME it was given is not the user's own. */
export const notOwnHomeLine = (what: string, home: string) =>
  `${what}: this HOME (${home}) is not your own home, so its LaunchAgents are not yours; nothing was changed. Run it from your own account's shell.`
