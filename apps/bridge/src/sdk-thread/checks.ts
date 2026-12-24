// What an SDK session is checked against before anything is sent to it. The thread must bill the owner's own paid Claude plan, never a
// key or a provider: (1) no loaded settings source may carry an apiKeyHelper, a key, a provider or an endpoint setting (the child
// loads them itself, and Talos cannot take a line out of the owner's own file, so the start is refused instead); (2) the SDK's own
// account report must say a paid claude.ai login (the probe's v6 rule, proven on the owner's Max login, which the SDK names "Claude
// Ultra"). Also here: the older-claude warning, which never refuses a start.

import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { smallText } from '../fsutil.ts'
import { say, TRAY } from '../owner-words.ts'
import { sessionSettingsFolders } from '../worker/project-settings.ts'

/** Shown to the owner when a loaded settings file would bill per token (the names are the setting's, never its value). */
export const billingSettingLine = (names: string[], session: 'thread' | 'main' = 'thread'): string => {
  if (names.some((name) => /: (cannot |invalid )/.test(name))) {
    const target = session === 'main' ? 'Main' : 'this thread'
    return `Talos could not verify the Claude settings for ${target} (${names.join(', ')}). Check those settings before starting again.`
  }
  const setting = `A key or provider setting in your Claude settings (${names.join(', ')})`
  return session === 'main'
    ? `${setting} would bill Main per token, so remove it before starting Main.`
    : `${setting} would bill this thread per token, so its session did not start. Remove it, then send the message again.`
}

/** The variables that would take the owner's login's place (a key, a provider, an endpoint): taken out of the child, refused in settings. */
export const BILLING_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AWS_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_BEARER_TOKEN_BEDROCK',
] as const

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/** The folder the child's Claude Code keeps its files in: its CLAUDE_CONFIG_DIR, else `$HOME/.claude` (null when the env names neither). */
export function childConfigDir(env: Record<string, string | undefined>): string | null {
  return env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, '.claude') : null)
}

/** The child's user-scope settings file. */
export function userSettingsPath(env: Record<string, string | undefined>): string | null {
  const dir = childConfigDir(env)
  return dir ? join(dir, 'settings.json') : null
}

/** Claude Code's managed settings files (an organization's, on Linux and on a Mac): loaded whatever the setting sources say. */
export const MANAGED_SETTINGS = [
  '/etc/claude-code/managed-settings.json',
  '/Library/Application Support/ClaudeCode/managed-settings.json',
]

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException | null)?.code === 'ENOENT'
export const SDK_SETTINGS_MAX_BYTES = 256 * 1024

function settingsPathAbsent(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined
  } catch {
    return false
  }
}

/** The names of billing settings or a description of an invalid document, with no values. `null`: the text is not JSON at all. */
function namesIn(text: string): string[] | null {
  let s: unknown
  try {
    s = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return ['invalid settings JSON']
  const o = s as { apiKeyHelper?: unknown; env?: unknown }
  const found: string[] = []
  if (o.apiKeyHelper) found.push('apiKeyHelper')
  for (const k of BILLING_ENV) {
    const v = (o.env as Record<string, unknown> | null | undefined)?.[k]
    if (!v) continue
    if (k.startsWith('CLAUDE_CODE_USE_') && typeof v === 'string' && /^(?:0|false)$/i.test(v)) continue
    found.push(`env.${k}`)
  }
  return found
}

/** Check every settings source loaded by the SDK before starting Claude. */
export function loadedBillingSettings(o: {
  env: Record<string, string | undefined>
  cwd: string
  sources: readonly string[]
  planSettings: string | null
  /**
   * Main passes a list: a source whose text is not JSON at all is named in it (a file name, never its text) and is not refused,
   * because Claude Code ignores such a source (proven by scripts/captures/settings-nonjson-capture.sh), so Main starts strict instead.
   * Without it (a thread) the same source is refused as before. A source that parses, an unreadable one and valid JSON that is not an
   * object are refused either way.
   */
  unparsed?: string[]
  /** What to call the plan's own settings in `unparsed` (its file name when it came from a file). */
  planName?: string
  readFile?: (p: string) => string | null
  managedPaths?: readonly string[]
  managedSetting?: string | null | undefined
}): string[] {
  const read = o.readFile ?? ((path) => smallText(path, SDK_SETTINGS_MAX_BYTES))
  const out: string[] = []
  const add = (label: string, text: string, file?: string) => {
    const names = namesIn(text)
    if (names === null) {
      if (o.unparsed) o.unparsed.push(file ?? 'the settings given to the session')
      else out.push(`${label}: invalid settings JSON`)
    } else out.push(...names.map((n) => `${label}: ${n}`))
  }
  const scan = (label: string, path: string, required = false) => {
    try {
      const text = read(path)
      if (text !== null) add(label, text, `${label.split(' ')[0]} ${basename(path)}`)
      else if (required || !o.readFile) out.push(`${label}: cannot read settings`)
    } catch (e) {
      if (required || !missing(e) || (!o.readFile && !settingsPathAbsent(path)))
        out.push(`${label}: cannot read settings`)
    }
  }
  if (o.sources.includes('user')) {
    const p = userSettingsPath(o.env)
    if (p) scan('user', p)
  }
  const scopes = (
    [
      ['project', 'settings.json'],
      ['local', 'settings.local.json'],
    ] as const
  ).filter(([scope]) => o.sources.includes(scope))
  if (scopes.length > 0) {
    const found = sessionSettingsFolders(o.cwd, o.cwd)
    if ('problem' in found) out.push('project/local: cannot resolve git settings folders')
    else
      for (const [scope, name] of scopes)
        for (const { folder } of found.folders) scan(scope, join(folder, '.claude', name))
  }
  for (const p of o.managedPaths ?? MANAGED_SETTINGS) {
    scan('managed', p)
    const dropIns = join(dirname(p), 'managed-settings.d')
    try {
      for (const name of readdirSync(dropIns).sort())
        if (name.endsWith('.json') && !name.startsWith('.')) scan('managed', join(dropIns, name), true)
    } catch (e) {
      if (!missing(e)) out.push('managed: cannot list settings drop-ins')
    }
  }
  if (o.managedSetting?.trimStart().startsWith('{'))
    add('managed', o.managedSetting.trim(), 'managed settings given to the session')
  else if (o.managedSetting) scan('managed', resolve(o.cwd, o.managedSetting), true)
  else if (o.managedSetting !== undefined) out.push('managed: cannot read settings')
  if (o.planSettings !== null) add('the thread’s own settings', o.planSettings, o.planName)
  return out
}

const planWord = (v: unknown): string | null => {
  if (typeof v !== 'string' || !/^\s*claude(\s|$)/i.test(v)) return null
  return v.trim().split(/\s+/)[1]?.toLowerCase() ?? ''
}

/**
 * Why the SDK's account report is not the owner's paid plan, or null when it is: a first-party provider, no API key, a normal login
 * (no token source, or claude.ai; "none" with no plan is a Claude never signed in), and a subscription named "Claude <plan>" that is not Free and not the API fallback. Anything
 * missing is unknown, and unknown stops the start. `fileToken`: this start itself put the owner's token-file login in the child's
 * environment, so that token's source is the owner's login too.
 */
export function accountProblem(account: unknown, o: { fileToken?: boolean } = {}): AccountProblemCode | null {
  if (!account || typeof account !== 'object') return 'no account report'
  const a = account as {
    apiProvider?: unknown
    apiKeySource?: unknown
    tokenSource?: unknown
    subscriptionType?: unknown
    email?: unknown
  }
  if (a.apiProvider !== 'firstParty') return 'not a first-party login'
  if (a.apiKeySource !== undefined && a.apiKeySource !== null && a.apiKeySource !== 'none')
    return 'an API key is in use'
  const t = a.tokenSource
  // a Claude that was never signed in reports token source "none" and names no plan: that is "not signed in", not a foreign token
  if (t === 'none' && !a.email && (typeof a.subscriptionType !== 'string' || a.subscriptionType.trim() === ''))
    return 'not signed in'
  const login =
    t === undefined || t === null || t === 'claude.ai' || (o.fileToken === true && t === 'CLAUDE_CODE_OAUTH_TOKEN')
  if (!login) return 'not the claude.ai login'
  const plan = planWord(a.subscriptionType)
  if (plan === null || plan === '' || plan === 'free' || plan === 'api') return 'not a paid plan'
  return null
}

export type AccountProblemCode =
  | 'no account report'
  | 'not a first-party login'
  | 'an API key is in use'
  | 'not signed in'
  | 'not the claude.ai login'
  | 'not a paid plan'

const SUBSCRIPTION = 'Talos runs on a Claude Pro or Max subscription.'
const LOGIN = 'run `claude auth login`'

/** How the owner signs in on this computer, inside a sentence. `menu` false: the Mac app's Sign in to Claude… would do nothing here. */
export const signInWay = (menu = true): string =>
  say({
    mac: menu ? 'choose Sign in to Claude… in the Talos menu on your Mac' : `${LOGIN} in Terminal on your Mac`,
    linux: `${LOGIN} on this computer`,
    windows: `${TRAY} on the PC and choose Sign in to Claude…`,
  })

/** For a signed-in account without the plan: the app starts no new sign-in then, so only the command does. */
const otherAccount = (): string => {
  const get = 'Get Claude Pro or Max for this account'
  return say({
    mac: `${get}, or sign in with an account that has it: ${LOGIN} in Terminal. Then try again.`,
    linux: `${get}, or sign in with an account that has it: ${LOGIN} on this computer. Then try again.`,
    windows: `${get}, then try again.`,
  })
}

/** One plain sentence per refusal code: why Talos will not start and what to do. The code stays for audit lines; the owner reads this. */
const accountSentences = (): Record<AccountProblemCode, string> => ({
  'no account report': `${SUBSCRIPTION} Talos could not read which Claude account this computer is using, so it won't start. Try again. If that does not help, ${signInWay()}.`,
  'not a first-party login': `${SUBSCRIPTION} This computer's Claude is using another provider or a custom endpoint, so Talos won't start. Remove the provider setting (for example CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX or ANTHROPIC_BASE_URL), then try again.`,
  'an API key is in use': `${SUBSCRIPTION} This computer's Claude is using an API key, so Talos won't start. Remove ANTHROPIC_API_KEY (or the apiKeyHelper setting), then try again.`,
  'not signed in': `${SUBSCRIPTION} This computer's Claude is not signed in yet, so Talos won't start. To sign in with your Pro or Max account, ${signInWay()}.`,
  'not the claude.ai login': `${SUBSCRIPTION} This computer's Claude is signed in some other way than a claude.ai account, so Talos won't start. Remove ANTHROPIC_AUTH_TOKEN and any other token setting, then ${signInWay()}.`,
  'not a paid plan': `${SUBSCRIPTION} This computer's Claude is on a free or API plan, so Talos won't start. ${otherAccount()}`,
})

/** The owner's sentence for a refusal code. */
export const accountSentence = (code: AccountProblemCode): string => accountSentences()[code]

/** `accountProblem` as the owner's sentence, or null when the account is fine. */
export function accountProblemSentence(account: unknown, o: { fileToken?: boolean } = {}): string | null {
  const code = accountProblem(account, o)
  return code === null ? null : accountSentence(code)
}

const parts = (v: string): number[] | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** Is `installed` older than `pinned`? False when either is not a version (an unknown is a warning-free pass). */
export function olderVersion(installed: string | undefined, pinned: string | null): boolean {
  const a = installed ? parts(installed) : null
  const b = pinned ? parts(pinned) : null
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if ((a[i] as number) !== (b[i] as number)) return (a[i] as number) < (b[i] as number)
  return false
}

/**
 * What a start's init answer is judged by (runner.ts): the account problem (the start is refused), else null. An installed claude older
 * than the one the pinned SDK was built with is only a warning (an audit line), never a refusal.
 */
export function initProblem(
  init: { claude_code_version?: string; account?: unknown } | undefined,
  o: {
    thread: string
    fileToken: boolean
    audit: (e: string, f: Record<string, string>) => void
    pinned?: () => string | null
  },
): AccountProblemCode | null {
  const problem = accountProblem(init?.account, { fileToken: o.fileToken })
  if (problem !== null) return problem
  const pinned = (o.pinned ?? pinnedClaudeVersion)()
  if (olderVersion(init?.claude_code_version, pinned))
    o.audit('sdk_claude_older', {
      thread: o.thread,
      installed: String(init?.claude_code_version),
      sdk_wants: String(pinned),
    })
  return null
}

/** The claude version the pinned SDK package was built with (its package.json `claudeCodeVersion`), or null. */
export function pinnedClaudeVersion(): string | null {
  return sdkPackageVersion('claudeCodeVersion')
}

export function sdkPackageVersion(field: 'version' | 'claudeCodeVersion'): string | null {
  try {
    let dir = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'))
    for (let i = 0; i < 4; i++, dir = dirname(dir)) {
      const text = readText(join(dir, 'package.json'))
      if (!text) continue
      const pkg = JSON.parse(text) as { name?: string; version?: string; claudeCodeVersion?: string }
      if (pkg.name === '@anthropic-ai/claude-agent-sdk') return typeof pkg[field] === 'string' ? pkg[field] : null
    }
  } catch {
    // not found: no warning
  }
  return null
}
