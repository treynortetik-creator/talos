// The account-identity variables the Chronos child is given (issue 1780).
import { spawnSync } from 'node:child_process'

/**
 * Passed on to the Chronos child by name (an allowlist; nothing else of the bridge's environment goes). Chronos hands its own
 * claude child only what it was given, and Claude Code finds its sign-in through the account: a Run now child without USER and
 * LOGNAME failed with "Not logged in", where the clock run, started by launchd, carries them. No token, key or config folder is
 * here: the clock run has none of those either.
 */
export const IDENTITY_ENV = ['SHELL', 'TMPDIR'] as const

/**
 * The account name from the password entry of the real uid, so neither $USER nor $HOME can change it (under Bun,
 * os.userInfo() follows $USER). Absolute path and an empty environment, so a program planted on PATH cannot answer.
 * '' when it cannot be read.
 */
export function accountName(): string {
  const r = spawnSync('/usr/bin/id', ['-un'], { encoding: 'utf8', env: {} })
  return r.status === 0 ? r.stdout.trim() : ''
}

/** SHELL and TMPDIR out of `src`; USER and LOGNAME always from the password entry, never from `src`. */
export function identityEnv(src: Record<string, string | undefined>): Record<string, string> {
  const e: Record<string, string> = {}
  for (const k of IDENTITY_ENV) {
    const v = src[k]
    if (v) e[k] = v
  }
  const name = accountName()
  if (name) {
    e.USER = name
    e.LOGNAME = name
  }
  return e
}
