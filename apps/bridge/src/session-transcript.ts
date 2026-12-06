import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Claude Code's transcript of `sessionId`: `<config>/projects/<folder name>/<id>.jsonl`, written once the session has its first
 * message (or an /exit). The folder name is the real path with non-alphanumerics as "-" (Claude Code shortens one over 200
 * characters with a hash), so the exact name is tried first and then every folder: the id is a UUID, so a hit anywhere is
 * this session (also after an agent_dir change, where resuming gives the explicit resume error instead of a quiet new
 * conversation under the old id). Null when there is none.
 */
export function findTranscript(agentDir: string, sessionId: string, claudeDir: string): string | null {
  const projects = join(claudeDir, 'projects')
  let real = agentDir
  try {
    real = realpathSync(agentDir)
  } catch {
    // gone: the name as given
  }
  for (const d of new Set([real, agentDir])) {
    const p = join(projects, d.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`)
    if (existsSync(p)) return p
  }
  try {
    for (const d of readdirSync(projects)) {
      const p = join(projects, d, `${sessionId}.jsonl`)
      if (existsSync(p)) return p
    }
  } catch {
    // no projects folder yet
  }
  return null
}
