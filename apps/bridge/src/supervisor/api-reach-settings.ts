// The environment Main's connection really uses (#1898): Claude Code applies the `env` block of every settings source it loads on
// top of its process environment, so a proxy set only in ~/.claude/settings.json is still Main's route. This reads those blocks in
// Claude Code's order (user, project, local, flag settings, then managed, later wins) for the names that decide the route.
import { existsSync, readdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { smallText } from '../fsutil.ts'
import { childConfigDir, MANAGED_SETTINGS, SDK_SETTINGS_MAX_BYTES, userSettingsPath } from '../sdk-thread/checks.ts'
import { sessionSettingsFolders } from '../worker/project-settings.ts'

type Env = Record<string, string | undefined>

/** The names a settings `env` block may set that change where Main connects. */
const ROUTE_NAMES = new Set([
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
  'ALL_PROXY',
  'all_proxy',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
])

export type SettingsEnvInput = {
  /** Main's environment (names its config folder). */
  env: Env
  /** Main's folder: where project and local settings are. */
  cwd: string
  /** The setting sources Main loads (user, project, local). */
  sources: readonly string[]
  /** Main's own `--settings` value as JSON text, or null. */
  flagJSON: string | null
  /** The managed settings files (each with its managed-settings.d drop-ins). Default: Claude Code's own places. */
  managedPaths?: readonly string[]
  /** The `managed-settings` argument given to the session: inline JSON or a path; undefined when none. */
  managedSetting?: string | null | undefined
  /** Whether a path exists (a test swaps it in). */
  exists?: (path: string) => boolean
  /** The login name the per-user managed preferences are filed under. */
  username?: string
}

const MDM_PLIST = 'com.anthropic.claudecode.plist'

/** One more managed source Claude Code reads that is not an `env` block this reads: its presence means the route is not judged. */
function unreadManaged(i: SettingsEnvInput): boolean {
  const exists = i.exists ?? existsSync
  let user = i.username
  if (user === undefined) {
    try {
      user = userInfo().username
    } catch {
      user = ''
    }
  }
  const files = [
    `/Library/Managed Preferences/${MDM_PLIST}`,
    join(childConfigDir(i.env) ?? '/nonexistent', 'remote-settings.json'),
  ]
  if (user) files.push(`/Library/Managed Preferences/${user}/${MDM_PLIST}`)
  return files.some((f) => exists(f))
}

/** One document's env block: {} for none, null when the document cannot be read as settings. */
function envOf(text: string, managed: boolean): Env | null {
  if (text.trim() === '') return {}
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return null
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null
  // a managed document that names a policy helper has settings this does not read
  if (managed && ['policyHelper', 'policyHelpers'].some((k) => (root as Record<string, unknown>)[k] != null))
    return null
  const block = (root as { env?: unknown }).env
  if (block === undefined) return {}
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null
  const out: Env = {}
  for (const [k, v] of Object.entries(block))
    if (ROUTE_NAMES.has(k) && (typeof v === 'string' || typeof v === 'number')) out[k] = String(v)
  return out
}

/**
 * A reader for the route-deciding names the settings set, merged in order; called at each check, since a settings file can change.
 * It returns undefined when a source that exists cannot be read as settings (then the route cannot be judged); a file that is not
 * there is simply no settings.
 */
export function settingsEnvReader(i: SettingsEnvInput): () => Env | undefined {
  return () => {
    if (unreadManaged(i)) return undefined
    const docs: Array<{ file?: string; text?: string; managed?: boolean }> = []
    if (i.sources.includes('user')) {
      const user = userSettingsPath(i.env)
      if (user) docs.push({ file: user })
    }
    const names = [
      ['project', 'settings.json'],
      ['local', 'settings.local.json'],
    ] as const
    const wanted = names.filter(([scope]) => i.sources.includes(scope))
    if (wanted.length > 0) {
      const found = sessionSettingsFolders(i.cwd, i.cwd)
      if ('problem' in found) return undefined
      for (const [, name] of wanted)
        for (const { folder } of found.folders) docs.push({ file: join(folder, '.claude', name) })
    }
    if (i.flagJSON !== null) docs.push({ text: i.flagJSON })
    for (const p of i.managedPaths ?? MANAGED_SETTINGS) {
      docs.push({ file: p, managed: true })
      try {
        const dir = join(dirname(p), 'managed-settings.d')
        for (const n of readdirSync(dir).sort())
          if (n.endsWith('.json') && !n.startsWith('.')) docs.push({ file: join(dir, n), managed: true })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && (e as NodeJS.ErrnoException).code !== 'ENOTDIR')
          return undefined
      }
    }
    if (i.managedSetting?.trimStart().startsWith('{')) docs.push({ text: i.managedSetting, managed: true })
    else if (i.managedSetting) docs.push({ file: resolve(i.cwd, i.managedSetting), managed: true })
    const merged: Env = {}
    for (const d of docs) {
      let text = d.text
      if (text === undefined) {
        try {
          text = smallText(d.file as string, SDK_SETTINGS_MAX_BYTES) ?? undefined
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
          return undefined
        }
        if (text === undefined) return undefined
      }
      const e = envOf(text, d.managed === true)
      if (e === null) return undefined
      Object.assign(merged, e)
    }
    return merged
  }
}

/** Main's environment with the settings' route names on top; undefined when there is no environment or the settings cannot be read. */
export const routeEnv = (base: Env | null, read: (() => Env | undefined) | undefined) => (): Env | undefined => {
  const settings = read?.()
  return base && settings ? { ...base, ...settings } : undefined
}
