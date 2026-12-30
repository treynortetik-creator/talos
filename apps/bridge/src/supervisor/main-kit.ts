// Main's own skills: Talos's kit, a plugin of a local folder that the agent folder's settings switch on. Claude Code reads that switch only
// in a folder somebody trusted. A terminal asks for that; Main on the SDK is asked nothing and gets no skills. So its start writes the trust
// for the agent's own folder (folder-trust.ts has the rules), and where that can't be, hands Claude Code the kit by its path.
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { claudeConfigFile } from '../claude-dir.ts'
import { smallText } from '../fsutil.ts'
import { type FolderTrustResult, trustBeside } from './folder-trust.ts'
import { kitVendor } from './worker-hook.ts'
import { claudeJsonHome } from './worker-mcp.ts'

const KIT_PLUGIN = 'talos@talos-local'
const SETTINGS_MAX_BYTES = 1024 * 1024

/** The active kit's folder, or null when none is installed. */
function kitFolder(env: Record<string, string | undefined>, home?: string): string | null {
  const dir = join(kitVendor(env, home), 'current', 'talos-kit')
  return existsSync(join(dir, '.claude-plugin', 'plugin.json')) ? dir : null
}

/** A kit skill's file, for a note that names it: an agent without the skill reads it there and searches nothing. */
export function kitSkillFile(name: string, env: Record<string, string | undefined> = process.env): string | null {
  const dir = kitFolder(env)
  const file = dir && join(dir, 'skills', name, 'SKILL.md')
  return file && existsSync(file) ? file : null
}

/** Do the settings this start loads switch the kit on? The last file that names it decides, as in Claude Code. */
function kitSwitchedOn(agentDir: string, claudeDir: string, sources: readonly string[]): boolean {
  const files = {
    user: join(claudeDir, 'settings.json'),
    project: join(agentDir, '.claude', 'settings.json'),
    local: join(agentDir, '.claude', 'settings.local.json'),
  }
  let on = false
  for (const [source, file] of Object.entries(files)) {
    if (!sources.includes(source)) continue
    try {
      const v = JSON.parse(smallText(file, SETTINGS_MAX_BYTES) ?? '{}')?.enabledPlugins?.[KIT_PLUGIN]
      if (v !== undefined) on = v === true
    } catch {} // not JSON: Claude Code ignores it too
  }
  return on
}

/** How Main's start gets the kit: by the folder's trust, by the kit's path, or null (switched off, or there is none). */
export type KitWay = 'trust' | 'path' | null

/** On a new Mac the check of the sign-in ran just before and may still hold Claude Code's lock: this long is waited for it. */
const TRUST_WAIT_MS = 4_000

/**
 * The trust for the agent's own folder, asked for early in the start, so that a wait runs beside its other steps. null: no kit to load.
 * `waitMs` 0: one look. Main has the kit by its path then, but a job that runs `claude -p` in this folder has no skills before the trust is there.
 */
export async function trustMainFolder(
  sources: readonly string[],
  i: {
    agentDir: string
    talosHome: string
    home: string
    claudeDir: string
    env: Record<string, string | undefined>
  },
  waitMs = TRUST_WAIT_MS,
): Promise<FolderTrustResult | null> {
  if (!kitSwitchedOn(i.agentDir, i.claudeDir, sources)) return null
  try {
    return await trustBeside(
      {
        configFile: claudeConfigFile(claudeJsonHome(i.env, i.home, i.claudeDir), i.claudeDir),
        folder: realpathSync(i.agentDir),
        chosen: [i.agentDir],
        home: i.home,
        talosHome: i.talosHome,
        agentDir: i.agentDir,
        main: true,
      },
      waitMs,
    )
  } catch (e) {
    return { ok: false, why: `the agent folder cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})` }
  }
}

/** Makes this start load the kit. `r`: what trustMainFolder came to; `byPath`: the trust was there and the skills still weren't. */
export function prepareMainKit(
  options: Options,
  r: FolderTrustResult | null,
  i: {
    home: string
    env: Record<string, string | undefined>
    byPath: boolean
    audit: (event: string, fields?: Record<string, string>) => void
  },
): KitWay {
  if (!r) return null
  if (!r.ok) i.audit('main_folder_trust_refused', { why: r.why })
  else if (r.wrote) i.audit('main_folder_trust_accepted')
  if (r.ok && !i.byPath) return 'trust'
  const path = kitFolder(i.env, i.home)
  if (!path) return null
  options.plugins = [...(options.plugins ?? []), { type: 'local', path }]
  i.audit('main_kit_by_path')
  return 'path'
}

/** Are the kit's skills in the list the session started with? A session that gives no list is not judged. */
export const kitLoaded = (commands: unknown): boolean =>
  !Array.isArray(commands) || commands.some((c) => String(c?.name).startsWith('talos:'))
