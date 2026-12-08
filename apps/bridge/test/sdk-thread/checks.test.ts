// The two warnings' helpers (src/sdk-thread/checks.ts).
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
  let fixture: string | undefined
  afterEach(() => {
    if (fixture) rmSync(fixture, { recursive: true, force: true })
    fixture = undefined
  })
  // real path: git writes a worktree's gitdir already resolved, and the product refuses a pointer with a link on the way
  // (tmpdir() is /var/folders/..., a link to /private/var/... on macOS)
  const fixtureRoot = () => (fixture = realpathSync(mkdtempSync(join(tmpdir(), 'billing-settings-'))))
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }

  it('checks both the worktree and canonical repository settings from a nested working folder', () => {
    const root = fixtureRoot()
    const project = join(root, 'repo')
    const worktree = join(root, 'worktree')
    const gitdir = join(project, '.git', 'worktrees', 'branch')
    mkdirSync(join(worktree, 'nested'), { recursive: true })
    write(join(worktree, '.git'), `gitdir: ${gitdir}\n`)
    write(join(gitdir, 'commondir'), '../..\n')
    write(join(worktree, '.claude/settings.json'), '{"env":{"CLAUDE_CODE_USE_VERTEX":true}}')
    write(join(project, '.claude/settings.local.json'), '{"env":{"CLAUDE_CODE_USE_FOUNDRY":1}}')
    expect(
      loadedBillingSettings({
        ...base,
        cwd: join(worktree, 'nested'),
        sources: ['project', 'local'],
        planSettings: null,
      }),
    ).toEqual(['project: env.CLAUDE_CODE_USE_VERTEX', 'local: env.CLAUDE_CODE_USE_FOUNDRY'])
  })

  it('checks managed drop-ins and explicitly selected managed settings', () => {
    const root = fixtureRoot()
    const managed = join(root, 'managed-settings.json')
    write(join(root, 'managed-settings.d/20-provider.json'), '{"env":{"ANTHROPIC_FOUNDRY_API_KEY":"fixture"}}')
    write(join(root, 'managed-settings.d/note.txt'), 'notes')
    write(join(root, 'selected.json'), '\uFEFF{"env":{"ANTHROPIC_VERTEX_BASE_URL":"https://example.com"}}')
    const options = { ...base, cwd: root, sources: [], planSettings: null, managedPaths: [managed] }
    expect(loadedBillingSettings({ ...options, managedSetting: 'selected.json' })).toEqual([
      'managed: env.ANTHROPIC_FOUNDRY_API_KEY',
      'managed: env.ANTHROPIC_VERTEX_BASE_URL',
    ])
  })

  it('checks inline managed settings as a JSON object', () => {
    const options = { ...base, sources: [], managedPaths: [], planSettings: null }
    expect(loadedBillingSettings({ ...options, managedSetting: ' {} ' })).toEqual([])
    expect(loadedBillingSettings({ ...options, managedSetting: '{"env":{"CLAUDE_CODE_USE_VERTEX":true}}' })).toEqual([
      'managed: env.CLAUDE_CODE_USE_VERTEX',
    ])
  })

  it('refuses an existing settings path that cannot be read as a regular file', () => {
    const root = fixtureRoot()
    const managed = join(root, 'managed-settings.json')
    mkdirSync(managed)
    expect(loadedBillingSettings({ ...base, sources: [], planSettings: null, managedPaths: [managed] })).toEqual([
      'managed: cannot read settings',
    ])
  })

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

  it('refuses invalid JSON and accepts missing files and empty or switched-off values', () => {
    const readFile = (p: string) =>
      p.endsWith('settings.local.json')
        ? 'not json'
        : p.includes('/w/')
          ? JSON.stringify({ apiKeyHelper: '', env: { CLAUDE_CODE_USE_BEDROCK: '0', ANTHROPIC_BASE_URL: '' } })
          : null
    expect(
      loadedBillingSettings({ ...base, sources: ['user', 'project', 'local'], planSettings: '{}', readFile }),
    ).toEqual(['local: invalid settings JSON'])
  })
})

describe('loadedBillingSettings: a source that is not JSON (Main reports it, threads refuse)', () => {
  const base = { env: { HOME: '/h' }, cwd: '/w', managedPaths: [] as string[], sources: ['user'] as string[] }
  const broken = '{ "apiKeyHelper":"/bin/echo talos-fake-key", "env":{"ANTHROPIC_API_KEY":"talos-fake-key"}'
  it('with an unparsed list, a source that is not JSON is named there and is not a billing refusal', () => {
    const unparsed: string[] = []
    const got = loadedBillingSettings({ ...base, planSettings: null, readFile: () => broken, unparsed })
    expect(got).toEqual([])
    expect(unparsed).toEqual(['user settings.json'])
    expect(JSON.stringify(unparsed)).not.toContain('talos-fake')
  })

  it('names each kind of source by its file', () => {
    const unparsed: string[] = []
    loadedBillingSettings({
      ...base,
      sources: ['user', 'project', 'local'],
      planSettings: 'not json',
      planName: 'plan.json',
      readFile: (p) => (p.startsWith('/h/') || p.startsWith('/w/') ? broken : null),
      unparsed,
    })
    expect(unparsed).toEqual(['user settings.json', 'project settings.json', 'local settings.local.json', 'plan.json'])
  })

  it('without the list (a thread) the same source is still refused', () => {
    expect(loadedBillingSettings({ ...base, planSettings: null, readFile: () => broken })).toEqual([
      'user: invalid settings JSON',
    ])
  })

  it('a real billing key in a file that parses is refused even with the list', () => {
    const unparsed: string[] = []
    const got = loadedBillingSettings({
      ...base,
      planSettings: null,
      readFile: () => JSON.stringify({ apiKeyHelper: '/k' }),
      unparsed,
    })
    expect(got).toEqual(['user: apiKeyHelper'])
    expect(unparsed).toEqual([])
  })

  it('valid JSON that is not an object, and an unreadable file, are still refused with the list', () => {
    const unparsed: string[] = []
    expect(loadedBillingSettings({ ...base, planSettings: null, readFile: () => '[1]', unparsed })).toEqual([
      'user: invalid settings JSON',
    ])
    expect(
      loadedBillingSettings({
        ...base,
        planSettings: null,
        readFile: () => {
          throw Object.assign(new Error('x'), { code: 'EACCES' })
        },
        unparsed,
      }),
    ).toEqual(['user: cannot read settings'])
    expect(unparsed).toEqual([])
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
    // #870: a Claude that was never signed in (the O11 VM's report) is "not signed in", not a foreign token
    [{ apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: null }, 'not signed in', 'not signed in yet'],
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
  it('a never-signed-in Claude does not blame a token, and a real token source still does', () => {
    const never = accountProblemSentence({ apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: null })
    expect(never).toContain('claude auth login')
    expect(never).not.toContain('ANTHROPIC_AUTH_TOKEN')
    expect(accountProblemSentence({ ...ok, tokenSource: 'ANTHROPIC_AUTH_TOKEN' })).toContain('ANTHROPIC_AUTH_TOKEN')
    expect(accountProblem({ ...ok, tokenSource: 'none' })).toBe('not the claude.ai login') // a plan with no login: still odd
  })
  it('gives null for a good Max or Pro account', () => {
    expect(accountProblemSentence(ok)).toBeNull()
    expect(accountProblemSentence({ ...ok, subscriptionType: 'Claude Pro' })).toBeNull()
  })
})
