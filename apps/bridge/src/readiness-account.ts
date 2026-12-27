// Ported from t3code apps/server/src/provider/ClaudeProvider.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
import { existsSync } from 'node:fs'
import type { AccountInfo, Options, SDKControlGetUsageResponse, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { BILLING_ENV } from './claude-env.ts'
import { accountProblemSentence } from './sdk-thread/checks.ts'
import { CLAUDE_KEEP_DAYS } from './supervisor/worker-quiet-settings.ts'

function toTitleCaseWords(value: string): string {
  const parts: Array<string> = []
  for (const part of value.split(/[\s_-]+/g)) {
    if (part.length > 0) {
      parts.push(part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    }
  }
  return parts.join(' ')
}

function claudeSubscriptionLabel(subscriptionType: string | undefined): string | undefined {
  const normalized = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, '')
  if (!normalized) return undefined

  switch (normalized) {
    case 'claudemaxsubscription':
    case 'claudemax5xsubscription':
      return 'Max'
    case 'claudemax20xsubscription':
      return 'Ultra'
    case 'claudeenterprisesubscription':
      return 'Enterprise'
    case 'claudeteamsubscription':
      return 'Team'
    case 'claudeprosubscription':
      return 'Pro'
    case 'claudefreesubscription':
      return 'Free'
    case 'max':
    case 'maxplan':
    case 'max5':
      return 'Max'
    case 'max20':
      return 'Ultra'
    case 'enterprise':
      return 'Enterprise'
    case 'team':
      return 'Team'
    case 'pro':
      return 'Pro'
    case 'free':
      return 'Free'
    default:
      return toTitleCaseWords(subscriptionType!)
  }
}

function formatClaudeSubscriptionAuthLabel(subscriptionType: string): string {
  const subscriptionLabel = claudeSubscriptionLabel(subscriptionType) ?? toTitleCaseWords(subscriptionType)
  const normalized = subscriptionLabel.toLowerCase().replace(/[\s_-]+/g, '')

  if (normalized.startsWith('claude') && normalized.endsWith('subscription')) {
    return subscriptionLabel
  }
  if (normalized.startsWith('claude')) {
    return `${subscriptionLabel} Subscription`
  }
  if (normalized.endsWith('subscription')) {
    return `Claude ${subscriptionLabel}`
  }
  return `Claude ${subscriptionLabel} Subscription`
}

function hasApiKey(apiKeySource: string | undefined): boolean {
  return Boolean(apiKeySource) && apiKeySource !== 'none'
}

/** Probe completion only proves Claude started. Only tokenSource: "none" disproves auth. */
function claudeAuthStatus(capabilities: AccountInfo): 'authenticated' | 'unauthenticated' {
  if (capabilities.apiProvider !== undefined && capabilities.apiProvider !== 'firstParty') {
    return 'authenticated'
  }
  if (capabilities.tokenSource !== 'none') return 'authenticated'
  // API keys can authenticate with tokenSource: none; also check key and account fields.
  return hasApiKey(capabilities.apiKeySource) || capabilities.email || capabilities.subscriptionType
    ? 'authenticated'
    : 'unauthenticated'
}

/** Authentication and the subscription label are separate facts. Never return account identifiers. */
export function accountReport(account?: AccountInfo, o: { fileToken?: boolean } = {}) {
  return {
    signedIn: account ? claudeAuthStatus(account) === 'authenticated' : null,
    planLabel:
      account?.subscriptionType &&
      !hasApiKey(account.apiKeySource) &&
      (!account.apiProvider || account.apiProvider === 'firstParty')
        ? formatClaudeSubscriptionAuthLabel(account.subscriptionType)
        : null,
    tokenSource: account?.tokenSource ?? null,
    apiProvider: account?.apiProvider ?? null,
    apiKeySource: account?.apiKeySource ?? null,
    /** Why Talos won't start on this account, as one plain sentence; null when it is the owner's own login on a paid plan (Pro, Max, Team or Enterprise). */
    problem: accountProblemSentence(account, o),
  }
}

type Usage = Pick<SDKControlGetUsageResponse, 'rate_limits'>

/**
 * Whether the sign-in still works. Claude's own status only says that a sign-in is saved, also when it ran out. So the plan's limits are asked
 * for, which costs nothing of the plan. `model_scoped` is there only when the server itself answered; limits Claude kept from before lack it.
 * False is no proof of the opposite: offline looks the same.
 */
const answered = (usage: Usage | undefined): boolean => Array.isArray(usage?.rate_limits?.model_scoped)
const USAGE_MS = 10_000

export type ProbeQuery = (input: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
  initializationResult(): Promise<{ account?: AccountInfo }>
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(o: { skipBehaviors: boolean }): Promise<Usage>
  close(): void
}

/** `check`: also ask whether the sign-in still works (`checked` in the answer). */
export async function probeAccount(
  path: string,
  env: NodeJS.ProcessEnv,
  query?: ProbeQuery,
  cwd?: string,
  check = false,
): Promise<ReturnType<typeof accountReport> & { checked?: boolean }> {
  const abort = new AbortController()
  let prompt: ReturnType<typeof import('./apps/sdk-source.ts').neverYielding> | undefined
  const managedMcp =
    process.platform === 'darwin'
      ? '/Library/Application Support/ClaudeCode/managed-mcp.json'
      : '/etc/claude-code/managed-mcp.json'
  // asked as the agent starts (buildSdkThreadOptions): without the key and provider variables, which it never gets
  const own = Object.fromEntries(Object.entries(env).filter(([k]) => !(BILLING_ENV as readonly string[]).includes(k)))
  let session: ReturnType<ProbeQuery> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const { neverYielding } = await import('./apps/sdk-source.ts')
    const start = query ?? (await import('@anthropic-ai/claude-agent-sdk')).query
    prompt = neverYielding()
    session = start({
      prompt: prompt.iterable,
      options: {
        pathToClaudeCodeExecutable: path,
        abortController: abort,
        persistSession: false,
        settingSources: ['user', 'project', 'local'],
        settings: { disableAllHooks: true, cleanupPeriodDays: CLAUDE_KEEP_DAYS },
        allowedTools: [],
        mcpServers: {},
        ...(existsSync(managedMcp) ? {} : { strictMcpConfig: true }),
        ...(cwd ? { cwd } : {}),
        env: {
          ...own,
          MISE_OFFLINE: '1',
          ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
          FORCE_CODE_TERMINAL: undefined,
          CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
          CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
        },
        stderr: () => {},
      },
    })
    const within = <T>(work: Promise<T>, ms: number) =>
      Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          clearTimeout(timer)
          timer = setTimeout(() => resolve(undefined), ms)
        }),
      ])
    const init = await within(session.initializationResult(), 25_000)
    const report = accountReport(init?.account, { fileToken: Boolean(env.CLAUDE_CODE_OAUTH_TOKEN) })
    if (!check) return report
    const usage = report.signedIn
      ? session
          .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true })
          .catch(() => undefined)
      : undefined
    return { ...report, checked: answered(usage && (await within(usage, USAGE_MS))) }
  } catch {
    return accountReport()
  } finally {
    clearTimeout(timer)
    prompt?.end()
    abort.abort()
    session?.close()
  }
}
