// "Always allow" for a Claude Code tool rule: the entry schema, the cap, the words, and the hash the owner signs.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AGENT_CONFIG_ALLOWLIST,
  AgentConfig,
  alwaysToolHash,
  alwaysToolRuleString,
  alwaysToolRuleStrings,
  alwaysToolRuleWarning,
  CONFIG_PATCH_ALLOWLIST,
  projectRelativeRule,
  sessionRulesHash,
} from '../src/index.ts'

const at = '2026-11-29T10:00:00.000Z'
const entry = (tool: string, content: string, scope = 'main') => ({ tool, content, scope, added_at: at })
const readList = (raw: unknown) => AgentConfig.parse({ ...defaultConfig, always_allow_tools: raw }).always_allow_tools

describe('always_allow_tools entries', () => {
  it('drops one bad entry and keeps the others (asking again is the safe side)', () => {
    const list = readList([
      entry('Bash', 'git status'),
      { ...entry('Bash', 'ls'), extra: 1 }, // a key we do not know
      entry('Bash', '*'), // only wildcards: a whole-tool allow, never offered, never stored
      entry('Bash', 'ls‮'), // a hidden character
      entry('Bash', 'pwd', 'Not A Thread'),
      { tool: 'Bash', content: 'date', scope: 'main' }, // no added_at
      entry('Read', '/a/b'),
    ])
    expect(list?.map((e) => `${e.tool} ${e.content}`)).toEqual(['Bash git status', 'Read /a/b'])
  })
})

describe('the rule string Claude Code reads in permissions.allow', () => {
  it('escapes a bracket and a backslash, so a content can never end the rule early or add a second rule', () => {
    expect(alwaysToolRuleString({ tool: 'Bash', content: 'echo (a) b' })).toBe('Bash(echo \\(a\\) b)')
    expect(alwaysToolRuleString({ tool: 'Bash', content: 'x) , Bash(rm -rf ~' })).toBe('Bash(x\\) , Bash\\(rm -rf ~)')
    expect(alwaysToolRuleString({ tool: 'Bash', content: 'a\\b' })).toBe('Bash(a\\\\b)')
  })
  it('lists the rule strings of ONE scope, in order, never another scope or a repeat', () => {
    const list = [
      entry('Bash', 'git status'),
      entry('Bash', 'ls', 'research'),
      entry('Read', '//a/**'),
      entry('Bash', 'git status', 'research'),
    ]
    expect(alwaysToolRuleStrings(list, 'main')).toEqual(['Bash(git status)', 'Read(//a/**)'])
    expect(alwaysToolRuleStrings(list, 'research')).toEqual(['Bash(ls)', 'Bash(git status)'])
    expect(alwaysToolRuleStrings(list, 'nobody')).toEqual([])
    expect(alwaysToolRuleStrings(undefined, 'main')).toEqual([])
  })
})

describe('the warning on a broad rule (offered, never refused)', () => {
  const warn = (tool: string, content: string) => alwaysToolRuleWarning({ tool, content })

  it('warns when a rule grants arbitrary execution or file access', () => {
    expect(warn('Bash', 'sudo:*')).toBeTruthy()
    expect(warn('Edit', '**')).toBeTruthy()
    expect(warn('Read', '~/notes/a.md')).toBeUndefined()
  })
  it('keeps project relative rules out of global settings', () => {
    expect(projectRelativeRule({ tool: 'Read', content: '/src/**' })).toBe(true)
    expect(projectRelativeRule({ tool: 'Read', content: '//srv/app/**' })).toBe(false)
  })
})

describe('alwaysToolHash', () => {
  const rules = [{ tool: 'Bash', content: 'git status' }]
  it('binds the rules and the scope, and is not the session hash', () => {
    const h = alwaysToolHash(rules, 'main')
    expect(h).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(h).not.toBe(sessionRulesHash(rules))
    expect(alwaysToolHash(rules, 'research')).not.toBe(h)
    expect(alwaysToolHash([{ tool: 'Bash', content: 'git status ' }], 'main')).not.toBe(h)
    expect(alwaysToolHash([...rules], 'main')).toBe(h)
  })
})

describe('the agent can never write the list', () => {
  it("is open to the owner's phone patch and closed to the agent", () => {
    expect(CONFIG_PATCH_ALLOWLIST).toContain('always_allow_tools')
    expect(AGENT_CONFIG_ALLOWLIST).not.toContain('always_allow_tools')
  })
})
