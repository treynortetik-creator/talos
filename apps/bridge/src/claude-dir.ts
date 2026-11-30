// One answer to "where is Claude Code's config folder", for the lead fence, the guards installer and the worker context reader.
import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)

/** Claude Code's config folder: `CLAUDE_CONFIG_DIR` when set, else `<home>/.claude`. A value that is not an absolute path (`~/x` included) is an error. The caller reads the variable once. */
export function claudeConfigDir(home: string, configured?: string): string {
  if (!configured) return join(trim(home), '.claude')
  if (!isAbsolute(configured))
    throw new Error(`CLAUDE_CONFIG_DIR must be an absolute path (it is "${configured}"); fix it or unset it`)
  return trim(configured)
}

/** Main's Claude Code config folder: its own CLAUDE_CONFIG_DIR (from the login shell or the settings), else ~/.claude. */
export function mainClaudeDir(mainEnv: Record<string, string>, userHome: string): string {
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
