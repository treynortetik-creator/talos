// The two warnings' helpers (src/sdk-thread/checks.ts).
import { describe, expect, it } from 'bun:test'
import {
  accountProblem,
  accountProblemSentence,
  accountSentence,
  loadedBillingSettings,
  olderVersion,
  pinnedClaudeVersion,
  userSettingsPath,
} from '../../src/sdk-thread/checks.ts'

describe('olderVersion', () => {
  it('compares major, minor and patch, and treats anything that is not a version as no warning', () => {
    expect(olderVersion('2.1.100', '2.1.299')).toBe(true)
    expect(olderVersion('1.9.999', '2.0.0')).toBe(true)
    expect(olderVersion('2.1.299', '2.1.299')).toBe(false)
    expect(olderVersion('2.2.0', '2.1.299')).toBe(false)
    expect(olderVersion(undefined, '2.1.299')).toBe(false)
    expect(olderVersion('2.1.1', null)).toBe(false)
    expect(olderVersion('nightly', '2.1.299')).toBe(false)
  })

  it('finds the version the installed SDK package was built with', () => {
    expect(pinnedClaudeVersion()).toMatch(/^\d+\.\d+\.\d+/)
  })
})

describe('loadedBillingSettings', () => {
  const files = (m: Record<string, unknown>) => (p: string) => (p in m ? JSON.stringify(m[p]) : null)
  const base = { env: { HOME: '/h' }, cwd: '/w', managedPaths: ['/m/managed-settings.json'] }
  it('reads the child’s own CLAUDE_CONFIG_DIR, else ~/.claude', () => {
    expect(userSettingsPath({ CLAUDE_CONFIG_DIR: '/c', HOME: '/h' })).toBe('/c/settings.json')
    expect(userSettingsPath({ HOME: '/h' })).toBe('/h/.claude/settings.json')
    expect(userSettingsPath({})).toBeNull()
  })

  it('names an apiKeyHelper, a key and a provider setting, by the source that loads it, without a value', () => {
    const readFile = files({
      '/h/.claude/settings.json': { apiKeyHelper: '/k' },
      '/w/.claude/settings.json': { env: { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'https://x' } },
      '/w/.claude/settings.local.json': { env: { ANTHROPIC_API_KEY: 'sk-1', AWS_BEARER_TOKEN_BEDROCK: 'b' } },
      '/m/managed-settings.json': {
        env: { ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: 'true' },
      },
    })
    const got = loadedBillingSettings({ ...base, sources: ['user', 'project', 'local'], planSettings: null, readFile })
    expect(got).toEqual([
      'user: apiKeyHelper',
      'project: env.ANTHROPIC_BASE_URL',
      'project: env.CLAUDE_CODE_USE_BEDROCK',
      'local: env.ANTHROPIC_API_KEY',
      'local: env.AWS_BEARER_TOKEN_BEDROCK',
      'managed: env.ANTHROPIC_AUTH_TOKEN',
      'managed: env.CLAUDE_CODE_USE_VERTEX',
      'managed: env.CLAUDE_CODE_USE_FOUNDRY',
    ])
    expect(JSON.stringify(got)).not.toContain('sk-1')
  })

  it('looks only at the sources the session loads (managed settings and the plan’s own file always)', () => {
    const readFile = files({
      '/h/.claude/settings.json': { env: { ANTHROPIC_API_KEY: 'k' } },
      '/w/.claude/settings.json': { apiKeyHelper: '/k' },
      '/m/managed-settings.json': { apiKeyHelper: '/m' },
    })
    expect(loadedBillingSettings({ ...base, sources: ['user'], planSettings: null, readFile })).toEqual([
      'user: env.ANTHROPIC_API_KEY',
      'managed: apiKeyHelper',
    ])
    expect(
      loadedBillingSettings({ ...base, sources: [], planSettings: JSON.stringify({ apiKeyHelper: '/p' }), readFile }),
    ).toEqual(['managed: apiKeyHelper', 'the thread’s own settings: apiKeyHelper'])
  })

  it('passes settings that carry none, a file that is missing or not JSON, and an empty or switched-off value', () => {
    const readFile = (p: string) =>
      p.endsWith('settings.local.json')
        ? 'not json'
        : p.includes('/w/')
          ? JSON.stringify({ apiKeyHelper: '', env: { CLAUDE_CODE_USE_BEDROCK: '0', ANTHROPIC_BASE_URL: '' } })
          : null
    expect(
      loadedBillingSettings({ ...base, sources: ['user', 'project', 'local'], planSettings: '{}', readFile }),
    ).toEqual([])
  })
})

describe('accountProblem: the probe’s rule for a login billed to a paid plan', () => {
  const ok = {
    apiProvider: 'firstParty',
    subscriptionType: 'Claude Ultra',
    tokenSource: 'claude.ai',
    apiKeySource: 'none',
  }
  it('passes the owner’s own paid login, with the token source absent or claude.ai and no key', () => {
    expect(accountProblem(ok)).toBeNull()
    expect(accountProblem({ apiProvider: 'firstParty', subscriptionType: 'Claude Max' })).toBeNull()
    expect(accountProblem({ ...ok, tokenSource: undefined, apiKeySource: undefined })).toBeNull()
  })

  it('stops anything else: a key, another provider, another token, a free or API plan, or no report', () => {
    expect(accountProblem({ ...ok, apiKeySource: 'ANTHROPIC_API_KEY' })).not.toBeNull()
    expect(accountProblem({ ...ok, apiKeySource: 'apiKeyHelper' })).not.toBeNull()
    expect(accountProblem({ ...ok, apiProvider: 'bedrock' })).not.toBeNull()
    expect(accountProblem({ ...ok, apiProvider: undefined })).not.toBeNull()
    expect(accountProblem({ ...ok, tokenSource: 'ANTHROPIC_AUTH_TOKEN' })).not.toBeNull()
    expect(accountProblem({ ...ok, subscriptionType: 'Claude Free' })).not.toBeNull()
    expect(accountProblem({ ...ok, subscriptionType: 'Claude API' })).not.toBeNull()
    expect(accountProblem({ ...ok, subscriptionType: 'Max' })).not.toBeNull()
    expect(accountProblem({ ...ok, subscriptionType: undefined })).not.toBeNull()
    expect(accountProblem(undefined)).not.toBeNull()
    expect(accountProblem('Claude Max')).not.toBeNull()
  })

  it('takes the owner’s token-file login (CLAUDE_CODE_OAUTH_TOKEN) only when the start itself put that token in', () => {
    const tok = { ...ok, tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' }
    expect(accountProblem(tok)).not.toBeNull()
    expect(accountProblem(tok, { fileToken: true })).toBeNull()
  })
})

describe('accountSentence: one plain owner sentence per refusal code', () => {
  const ok = {
    apiProvider: 'firstParty',
    subscriptionType: 'Claude Max',
    tokenSource: 'claude.ai',
    apiKeySource: 'none',
  }
  const cases = [
    [undefined, 'no account report', 'claude auth login'],
    [{ ...ok, apiProvider: 'bedrock' }, 'not a first-party login', 'CLAUDE_CODE_USE_BEDROCK'],
    [{ ...ok, apiKeySource: 'ANTHROPIC_API_KEY' }, 'an API key is in use', 'Remove ANTHROPIC_API_KEY'],
    [{ ...ok, tokenSource: 'ANTHROPIC_AUTH_TOKEN' }, 'not the claude.ai login', 'ANTHROPIC_AUTH_TOKEN'],
    [{ ...ok, subscriptionType: 'Claude Free' }, 'not a paid plan', 'Pro or Max account'],
  ] as const
  it.each(cases)('%j gives the sentence for "%s"', (account, code, hint) => {
    expect(accountProblem(account)).toBe(code)
    const sentence = accountProblemSentence(account)
    expect(sentence).toBe(accountSentence(code))
    expect(sentence).toStartWith('Talos runs on a Claude Pro or Max subscription.')
    expect(sentence).toContain(hint)
    expect(sentence).not.toBe(code)
  })
  it('gives null for a good Max or Pro account', () => {
    expect(accountProblemSentence(ok)).toBeNull()
    expect(accountProblemSentence({ ...ok, subscriptionType: 'Claude Pro' })).toBeNull()
  })
})
