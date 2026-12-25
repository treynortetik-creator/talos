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
  alwaysToolRuleWords,
  alwaysToolWarning,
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
  it('refuses a tool name that is not a plain name (that entry is never written to a settings file)', () => {
    for (const tool of ['Bash(rm', 'Ba sh', '', '1Bash', 'Bash)']) {
      expect(alwaysToolRuleString({ tool, content: 'x' })).toBeUndefined()
    }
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
  it('a stored entry whose tool is not a plain name is dropped when the list is read', () => {
    expect(readList([entry('Bash(rm', 'x'), entry('Bash', 'ls')])?.map((e) => e.tool)).toEqual(['Bash'])
  })
})

describe('the warning on a broad rule (offered, never refused)', () => {
  const warn = (tool: string, content: string) => alwaysToolRuleWarning({ tool, content })
  it('says ANY for an interpreter or a shell the agent can hand any code to', () => {
    expect(warn('Bash', 'python:*')).toBe('Always allow lets the agent run ANY Python command')
    expect(warn('Bash', 'python3 -c:*')).toBe('Always allow lets the agent run ANY Python command')
    expect(warn('Bash', 'python* -c *')).toBe('Always allow lets the agent run ANY Python command')
    expect(warn('Bash', 'python*')).toBe('Always allow lets the agent run ANY Python command')
    expect(warn('Bash', 'node -e:*')).toBe('Always allow lets the agent run ANY JavaScript command')
    expect(warn('Bash', 'node:*')).toBe('Always allow lets the agent run ANY JavaScript command')
    expect(warn('Bash', 'bash:*')).toBe('Always allow lets the agent run ANY shell command')
    expect(warn('Bash', 'sh -c:*')).toBe('Always allow lets the agent run ANY shell command')
    expect(warn('Bash', 'zsh:*')).toBe('Always allow lets the agent run ANY shell command')
    expect(warn('Bash', '/usr/bin/python3:*')).toBe('Always allow lets the agent run ANY Python command')
    expect(warn('Bash', 'FOO=1 python:*')).toBe('Always allow lets the agent run ANY Python command')
  })

  it.each([
    ['Bash', 'sudo:*', 'ANY command, because `sudo` runs whatever follows it'],
    ['Bash', 'find . -exec:*', 'ANY command, because `find` can start other commands'],
    ['Bash', 'git config:*', 'ANY command, because `git config` can run what it is given'],
    ['Bash', 'ssh host:*', 'ANY command on another computer'],
    ['Bash', 'g*', 'ANY command that matches `g*`'],
    ['Read', '~/**', 'read ANY file in your home folder'],
    ['Edit', '//Users/**', 'change ANY file in `/Users/`'],
    ['Read', '/**', 'read ANY file in the project'],
    ['Edit', '**', 'change ANY file, anywhere'],
  ])('%s(%s): %s', (tool, content, says) => {
    expect(warn(tool, content)).toContain(says)
  })

  it('a named git command and a plain file rule say nothing', () => {
    expect([warn('Bash', 'git push:*'), warn('Read', '~/notes/a.md')]).toEqual([undefined, undefined])
  })
  it('a single-`/` file rule is project-relative (kept out of settings files); a `//` or `~` one is not, nor any Bash rule', () => {
    expect(projectRelativeRule({ tool: 'Read', content: '/src/**' })).toBe(true)
    expect(projectRelativeRule({ tool: 'Read', content: '//srv/app/**' })).toBe(false)
    expect(projectRelativeRule({ tool: 'Edit', content: '~/notes/**' })).toBe(false)
    expect(projectRelativeRule({ tool: 'Bash', content: '/usr/bin/true' })).toBe(false)
  })
  it('does not warn on a narrow rule: an exact command, a prefix of one tool, an interpreter with a script', () => {
    expect(warn('Bash', 'git status')).toBeUndefined()
    expect(warn('Bash', 'git push:*')).toBeUndefined()
    expect(warn('Bash', 'npm test:*')).toBeUndefined()
    expect(warn('Bash', 'python3 tools/lint.py:*')).toBeUndefined()
    expect(warn('Bash', 'python3 -c "print(1)"')).toBeUndefined() // an exact command, no wildcard
    expect(warn('Bash', 'node')).toBeUndefined()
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

it('the warning on a broad rule says what it lets the agent do, for every way to run anything', () => {
  const rows: Array<[string, string, RegExp | undefined]> = [
    ['Bash', 'sudo:*', /ANY command, because `sudo` runs whatever follows it/],
    ['Bash', 'npx:*', /ANY package's code/],
    ['Bash', 'uv run:*', /ANY package's code/],
    ['Bash', 'npm install:*', /install ANY package/],
    ['Bash', 'npm:*', /ANY package's code or script/],
    ['Bash', 'find:*', /`find` can start other commands/],
    ['Bash', 'docker:*', /can start other commands/],
    ['Bash', 'docker compose run:*', /can run what it is given/],
    ['Bash', 'ssh:*', /on another computer/],
    ['Bash', 'g*', /ANY command that matches/],
    ['Edit', '//Users/you/.zshrc', /runs by itself later/],
    ['Read', '//**', /read ANY file/],
    ['Bash', 'npx prettier --check:*', undefined], // one named package
  ]
  for (const [tool, content, says] of rows) {
    const w = alwaysToolWarning([{ tool, content }])
    if (says) expect(w, content).toMatch(says)
    else expect(w, content).toBeUndefined()
  }
  expect(alwaysToolRuleWords({ tool: 'Bash', content: 'git:*' })).toBe('run any command starting with `git`')
})
