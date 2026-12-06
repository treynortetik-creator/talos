// What an SDK session is checked against before anything is sent to it. The thread must bill the owner's own paid Claude plan, never a
// key or a provider: (1) no loaded settings source may carry an apiKeyHelper, a key, a provider or an endpoint setting (the child
// loads them itself, and Talos cannot take a line out of the owner's own file, so the start is refused instead); (2) the SDK's own
// account report must say a paid claude.ai login (the probe's v6 rule, proven on the owner's Max login, which the SDK names "Claude
// Ultra"). Also here: the older-claude warning, which never refuses a start.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Shown to the owner when a loaded settings file would bill per token (the names are the setting's, never its value). */
export const billingSettingLine = (names: string[], session: 'thread' | 'main' = 'thread'): string => {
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

/** The names (never values) of billing settings in one settings text: `apiKeyHelper`, and key, provider or endpoint variables in `env`. */
function namesIn(text: string | null): string[] {
  if (text === null) return []
  let s: unknown
  try {
    s = JSON.parse(text)
  } catch {
    return []
  }
  if (!s || typeof s !== 'object') return []
  const o = s as { apiKeyHelper?: unknown; env?: unknown }
  const found: string[] = []
  if (typeof o.apiKeyHelper === 'string' && o.apiKeyHelper !== '') found.push('apiKeyHelper')
  if (o.env && typeof o.env === 'object')
    for (const k of BILLING_ENV) {
      const v = (o.env as Record<string, unknown>)[k]
      if (typeof v === 'string' && v !== '' && v !== '0' && v.toLowerCase() !== 'false') found.push(`env.${k}`)
    }
  return found
}

/**
 * The billing settings in every settings source the session loads, each as `source: name`: the user's (the child's CLAUDE_CONFIG_DIR or
 * ~/.claude), the folder's project and local files when those sources are loaded, the managed files always, and the plan's own
 * settings file (`planSettings`, its text). A file that is missing or not JSON carries none.
 */
export function loadedBillingSettings(o: {
  env: Record<string, string | undefined>
  cwd: string
  sources: readonly string[]
  planSettings: string | null
  readFile?: (p: string) => string | null
  managedPaths?: readonly string[]
}): string[] {
  const read = o.readFile ?? readText
  const out: string[] = []
  const add = (label: string, text: string | null) => out.push(...namesIn(text).map((n) => `${label}: ${n}`))
  if (o.sources.includes('user')) {
    const p = userSettingsPath(o.env)
    if (p) add('user', read(p))
  }
  if (o.sources.includes('project')) add('project', read(join(o.cwd, '.claude', 'settings.json')))
  if (o.sources.includes('local')) add('local', read(join(o.cwd, '.claude', 'settings.local.json')))
  for (const p of o.managedPaths ?? MANAGED_SETTINGS) add('managed', read(p))
  add('the thread’s own settings', o.planSettings)
  return out
}

const planWord = (v: unknown): string | null => {
  if (typeof v !== 'string' || !/^\s*claude(\s|$)/i.test(v)) return null
  return v.trim().split(/\s+/)[1]?.toLowerCase() ?? ''
}

/**
 * Why the SDK's account report is not the owner's paid plan, or null when it is: a first-party provider, no API key, a normal login
 * (no token source, or claude.ai), and a subscription named "Claude <plan>" that is not Free and not the API fallback. Anything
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
  }
  if (a.apiProvider !== 'firstParty') return 'not a first-party login'
  if (a.apiKeySource !== undefined && a.apiKeySource !== null && a.apiKeySource !== 'none')
    return 'an API key is in use'
  const t = a.tokenSource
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
  | 'not the claude.ai login'
  | 'not a paid plan'

const SUBSCRIPTION = 'Talos runs on a Claude Pro or Max subscription.'

/** One plain sentence per refusal code: why Talos will not start and what to do. The code stays for audit lines; the owner reads this. */
const ACCOUNT_SENTENCES: Record<AccountProblemCode, string> = {
  'no account report': `${SUBSCRIPTION} Talos could not read which Claude account this computer is using, so it won't start. Make sure \`claude\` runs here, then sign in with \`claude auth login\`.`,
  'not a first-party login': `${SUBSCRIPTION} This computer's Claude is using another provider or a custom endpoint, so Talos won't start. Remove the provider setting (for example CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX or ANTHROPIC_BASE_URL), then sign in with \`claude auth login\`.`,
  'an API key is in use': `${SUBSCRIPTION} This computer's Claude is using an API key, so Talos won't start. Remove ANTHROPIC_API_KEY (or the apiKeyHelper setting), then sign in with \`claude auth login\`.`,
  'not the claude.ai login': `${SUBSCRIPTION} This computer's Claude is signed in some other way than a claude.ai account, so Talos won't start. Remove ANTHROPIC_AUTH_TOKEN and any other token setting, then sign in with \`claude auth login\`.`,
  'not a paid plan': `${SUBSCRIPTION} This computer's Claude is on a free or API plan, so Talos won't start. Sign in with a Pro or Max account using \`claude auth login\`.`,
}

/** The owner's sentence for a refusal code. */
export const accountSentence = (code: AccountProblemCode): string => ACCOUNT_SENTENCES[code]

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
