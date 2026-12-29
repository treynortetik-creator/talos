// One answer to "where is Claude Code's config folder", for the lead fence, the guards installer and the worker context reader.
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { homeFor } from './test-run.ts'

const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR` when set, else `<home>/.claude`. A value that is not an absolute path (`~/x` included) is an error. The caller reads the variable once. */
export function claudeConfigDir(home: string, configured?: string): string {
  if (!configured) return join(homeFor('Claude folder', trim(home)), '.claude')
  if (!isAbsolute(configured))
    throw new Error(`CLAUDE_CONFIG_DIR must be an absolute path (it is "${configured}"); fix it or unset it`)
  return trim(configured)
}

/** Main's Claude Code config folder: its own CLAUDE_CONFIG_DIR (from the login shell or the settings), else ~/.claude. */
export function mainClaudeDir(mainEnv: Record<string, string | undefined>, userHome: string): string {
  try {
    return claudeConfigDir(userHome, mainEnv.CLAUDE_CONFIG_DIR || undefined)
  } catch {
    return join(userHome, '.claude')
  }
}

/**
 * The global config file Claude Code reads (2.1.322): `<legacyDir>/.config.json` when that is a non-empty regular file (the older
 * name; legacyDir is CLAUDE_CONFIG_DIR or `~/.claude`), else `<configHome>/.claude.json` (configHome is CLAUDE_CONFIG_DIR when set,
 * else the home folder). One rule for every place that reads or guards it.
 */
export function claudeConfigFile(configHome: string, legacyDir?: string): string {
  if (legacyDir) {
    const legacy = join(trim(legacyDir), '.config.json')
    try {
      const st = statSync(legacy)
      if (st.isFile() && st.size > 0) return legacy
    } catch {}
  }
  return join(trim(configHome) || '/', '.claude.json')
}

/** A backup larger than this is not read: Claude Code's config is well under it, and a planted huge file must not stall the supervisor. */
const BACKUP_MAX_BYTES = 8 * 1024 * 1024

/** Check earlier OAuth sign-ins in Claude Code's config backups. The current config alone is just the current login. */
export function knownClaudeAccount(email: string, env: Record<string, string>): boolean {
  if (!env.HOME || !isAbsolute(env.HOME) || !/^[^\s@]+@[^\s@]+$/.test(email)) return false
  try {
    const dir = claudeConfigDir(env.HOME, env.CLAUDE_CONFIG_DIR)
    const config = claudeConfigFile(env.CLAUDE_CONFIG_DIR || env.HOME, dir)
    const backups = join(dir, 'backups')
    return readdirSync(backups).some((name) => {
      if (!name.startsWith(`${basename(config)}.backup.`)) return false
      try {
        // only a regular file of a sane size: a link, FIFO or device could point anywhere or block this synchronous read (review R1-1)
        const st = lstatSync(join(backups, name))
        if (!st.isFile() || st.size > BACKUP_MAX_BYTES) return false
        const account = JSON.parse(readFileSync(join(backups, name), 'utf8'))?.oauthAccount
        return typeof account?.emailAddress === 'string' && account.emailAddress.toLowerCase() === email.toLowerCase()
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}
