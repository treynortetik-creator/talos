// "Always allow" for a Claude Code tool rule: the entry schema, the cap, the words, and the hash the owner signs.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AGENT_CONFIG_ALLOWLIST,
  AgentConfig,
  ALWAYS_TOOLS_MAX,
  AlwaysToolEntry,
  alwaysToolButtonWords,
  alwaysToolHash,
  alwaysToolRuleString,
  alwaysToolRuleStrings,
  alwaysToolRuleWarning,
  alwaysToolRuleWords,
  alwaysToolWarning,
  CONFIG_PATCH_ALLOWLIST,
  CONFIG_TRUST_KEYS,
  projectRelativeRule,
  sessionRulesHash,
} from '../src/index.ts'

const at = '2026-11-29T10:00:00.000Z'
const entry = (tool: string, content: string, scope = 'main') => ({ tool, content, scope, added_at: at })
const readList = (raw: unknown) => AgentConfig.parse({ ...defaultConfig, always_allow_tools: raw }).always_allow_tools

describe('always_allow_tools entries', () => {
  it('reads a clean entry exactly as written', () => {
    expect(readList([entry('Bash', 'git status', 'research')])).toEqual([entry('Bash', 'git status', 'research')])
  })

  it('reads as no list when absent, or when it is not a list', () => {
    expect(readList(undefined)).toBeUndefined()
    expect(readList('all')).toBeUndefined()
    expect(readList({ tool: 'Bash' })).toBeUndefined()
  })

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

  it('keeps one entry per (tool, content, scope): the same rule in another scope is its own entry', () => {
    const list = readList([entry('Bash', 'ls'), entry('Bash', 'ls'), entry('Bash', 'ls', 'research')])
    expect(list?.map((e) => e.scope)).toEqual(['main', 'research'])
  })

  it('caps the list at ALWAYS_TOOLS_MAX', () => {
    const many = Array.from({ length: ALWAYS_TOOLS_MAX + 10 }, (_, i) => entry('Bash', `echo ${i}`))
    expect(readList(many)).toHaveLength(ALWAYS_TOOLS_MAX)
  })

  it('refuses a scope that is not main or a thread id', () => {
    expect(AlwaysToolEntry.safeParse(entry('Bash', 'ls', 'all')).success).toBe(false)
    expect(AlwaysToolEntry.safeParse(entry('Bash', 'ls', 'General')).success).toBe(false)
  })
})

describe('the rule string Claude Code reads in permissions.allow', () => {
  it('is Tool(content) for a plain rule, exactly as Claude Code offered it', () => {
    expect(alwaysToolRuleString({ tool: 'Bash', content: 'git status' })).toBe('Bash(git status)')
    expect(alwaysToolRuleString({ tool: 'Bash', content: 'git push:*' })).toBe('Bash(git push:*)')
    expect(alwaysToolRuleString({ tool: 'Read', content: '//srv/app/**' })).toBe('Read(//srv/app/**)')
    expect(alwaysToolRuleString({ tool: 'mcp__files__read', content: 'a' })).toBe('mcp__files__read(a)')
  })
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

describe('the words', () => {
  it('names a Bash rule by its command and the scope by its name', () => {
    expect(alwaysToolButtonWords([{ tool: 'Bash', content: 'git status' }], 'General')).toBe(
      'Always allow: run `git status` in General',
    )
  })
  it('names another tool, and lists several rules', () => {
    expect(
      alwaysToolButtonWords(
        [
          { tool: 'Bash', content: 'ls' },
          { tool: 'Bash', content: 'pwd' },
          { tool: 'Read', content: '/a/b' },
        ],
        'the main agent',
      ),
    ).toBe('Always allow: run `ls`, run `pwd` and use Read on `/a/b` in the main agent')
  })
  it('says a prefix rule as "any command starting with", and an exact command as itself', () => {
    expect(alwaysToolRuleWords({ tool: 'Bash', content: 'git push:*' })).toBe(
      'run any command starting with `git push`',
    )
    expect(alwaysToolRuleWords({ tool: 'Bash', content: 'npm * test' })).toBe('run any command matching `npm * test`')
    expect(alwaysToolRuleWords({ tool: 'Bash', content: 'git status' })).toBe('run `git status`')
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
  it('says ANY command for a wrapper that runs whatever follows it', () => {
    for (const w of ['env', 'xargs', 'eval', 'sudo']) {
      expect(warn('Bash', `${w}:*`)).toBe(
        `Always allow lets the agent run ANY command, because \`${w}\` runs whatever follows it`,
      )
    }
  })
  it("says ANY package's code for a package runner left open, one word or two", () => {
    for (const r of ['npx', 'bunx', 'uvx', 'pipx'])
      expect(warn('Bash', `${r}:*`)).toBe(
        `Always allow lets the agent run ANY package's code, because \`${r}\` fetches and runs what it is given`,
      )
    for (const r of ['pnpm dlx', 'npm exec', 'uv run', 'yarn dlx'])
      expect(warn('Bash', `${r}:*`)).toBe(
        `Always allow lets the agent run ANY package's code, because \`${r}\` fetches and runs what it is given`,
      )
    expect(warn('Bash', 'npx prettier --check:*')).toBeUndefined() // one named package
    for (const c of ['npm run:*', 'pnpm run:*', 'yarn run:*', 'go run:*'])
      expect(warn('Bash', c)).toMatch(/run ANY package's code, because/)
    for (const c of ['npm install:*', 'npm i:*', 'pip install:*', 'uv pip install:*'])
      expect(warn('Bash', c)).toMatch(/install ANY package, and a package runs its own install code/)
    for (const c of ['docker:*', 'kubectl:*', 'crontab:*', 'launchctl:*', 'cargo:*'])
      expect(warn('Bash', c)).toMatch(/can start other commands/)
    expect(warn('Bash', 'docker compose run:*')).toMatch(/`docker compose run` can run what it is given/)
    expect(warn('Bash', 'docker compose logs:*')).toBeUndefined()
    expect(warn('Bash', 'docker compose ps:*')).toBeUndefined()
    expect(warn('Edit', '/src/.profile-helpers/**')).not.toMatch(/runs by itself later/)
    expect(warn('Edit', '/src/.profiles/a.ts')).toBeUndefined()
    expect(warn('Bash', 'npm run:*')).toMatch(/runs whatever script or program it is given/)
    expect(warn('Bash', 'npx:*')).toMatch(/fetches and runs what it is given/)
    expect(warn('Bash', 'kubectl exec:*')).toMatch(/`kubectl exec` can run what it is given/)
    expect(warn('Edit', '~/.zshrc')).toMatch(/a file that runs by itself later/)
    expect(warn('Write', '//Users/alex/Library/LaunchAgents/x.plist')).toMatch(/a file that runs by itself later/)
    expect(warn('Read', '~/.zshrc')).toBeUndefined() // reading it runs nothing
    expect(warn('Bash', 'npm install')).toBeUndefined() // the project's own install, exact
    expect(warn('Bash', 'docker ps')).toBeUndefined()
    expect(warn('Bash', 'uv run pytest:*')).toBeUndefined()
  })
  it('says ANY command for a command that can start others, left open (find -exec, awk system(), git -c, make)', () => {
    for (const c of ['find', 'awk', 'git', 'make'])
      expect(warn('Bash', `${c}:*`)).toBe(
        `Always allow lets the agent run ANY command, because \`${c}\` can start other commands`,
      )
    expect(warn('Bash', 'git status')).toBeUndefined()
    expect(warn('Bash', 'git push:*')).toBeUndefined() // the rule people tap most: a named git command
    expect(warn('Bash', 'make test')).toBeUndefined()
    expect(warn('Bash', 'find . -name x')).toBeUndefined() // exact: nothing can be added
    // find and awk: ANY wildcard after them can add a command of their own
    for (const c of ['find . -name:*', 'find . -exec:*', 'find src -name *.ts', 'awk -f x.awk:*'])
      expect(warn('Bash', c)).toMatch(/run ANY command, because `(find|awk)` can start other commands/)
  })
  it('says ANY for package managers left open, runner forms, git config, docker run, ssh and more wrappers', () => {
    for (const c of ['npm:*', 'pnpm:*', 'yarn:*']) expect(warn('Bash', c)).toMatch(/run ANY package's code or script/)
    for (const c of ['bun:*', 'deno:*'])
      expect(warn('Bash', c)).toBe('Always allow lets the agent run ANY JavaScript command')
    for (const c of [
      'pnpm exec:*',
      'yarn exec:*',
      'npm x:*',
      'bun run:*',
      'deno run:*',
      'uv run python:*',
      'uv tool run:*',
    ])
      expect(warn('Bash', c)).toMatch(/run ANY package's code, because/)
    expect(warn('Bash', 'git config:*')).toMatch(/`git config` can run what it is given/)
    expect(warn('Bash', 'docker run:*')).toMatch(/`docker run` can run what it is given/)
    expect(warn('Bash', 'ssh host:*')).toBe(
      'Always allow lets the agent run ANY command on another computer, through `ssh`',
    )
    for (const w of ['timeout', 'nice', 'watch', 'parallel'])
      expect(warn('Bash', `${w}:*`)).toMatch(new RegExp(`because \`${w}\` runs whatever follows it`))
    expect(warn('Bash', 'uv run pytest:*')).toBeUndefined()
    expect(warn('Bash', 'npm test:*')).toBeUndefined()
    expect(warn('Edit', '**')).toBe('Always allow lets the agent change ANY file, anywhere')
  })
  it('a single-`/` file rule is project-relative (kept out of settings files); a `//` or `~` one is not, nor any Bash rule', () => {
    expect(projectRelativeRule({ tool: 'Read', content: '/src/**' })).toBe(true)
    expect(projectRelativeRule({ tool: 'Read', content: '//srv/app/**' })).toBe(false)
    expect(projectRelativeRule({ tool: 'Edit', content: '~/notes/**' })).toBe(false)
    expect(projectRelativeRule({ tool: 'Bash', content: '/usr/bin/true' })).toBe(false)
  })
  it('says ANY command that matches for a wildcard in the command name itself', () => {
    expect(warn('Bash', 'g*')).toBe('Always allow lets the agent run ANY command that matches `g*`')
  })
  it('does not warn on a narrow rule: an exact command, a prefix of one tool, an interpreter with a script', () => {
    expect(warn('Bash', 'git status')).toBeUndefined()
    expect(warn('Bash', 'git push:*')).toBeUndefined()
    expect(warn('Bash', 'npm test:*')).toBeUndefined()
    expect(warn('Bash', 'python3 tools/lint.py:*')).toBeUndefined()
    expect(warn('Bash', 'python3 -c "print(1)"')).toBeUndefined() // an exact command, no wildcard
    expect(warn('Bash', 'node')).toBeUndefined()
  })
  it('says ANY file for a ** glob at the home folder or above, by what the tool does', () => {
    expect(warn('Read', '~/**')).toBe('Always allow lets the agent read ANY file in your home folder')
    expect(warn('Edit', '~/**')).toBe('Always allow lets the agent change ANY file in your home folder')
    expect(warn('Write', '//Users/**')).toBe('Always allow lets the agent change ANY file in `/Users/`')
    expect(warn('Read', '//Users/alex/**')).toBe('Always allow lets the agent read ANY file in `/Users/alex/`')
    expect(warn('Grep', '//home/alex/**/*.ts')).toBe('Always allow lets the agent read ANY file in `/home/alex/`')
    // a single leading `/` is the project's root in Claude Code, not the file system's
    expect(warn('Read', '/**')).toBe('Always allow lets the agent read ANY file in the project')
    expect(warn('Edit', '/src/**')).toBe("Always allow lets the agent change ANY file in the project's `src/` folder")
  })
  it('does not warn on a ** glob in a project folder, a single folder level, or a tool that is no file tool', () => {
    expect(warn('Read', '//Users/alex/work/app/**')).toBeUndefined()
    expect(warn('Edit', '~/work/app/src/**')).toBeUndefined()
    expect(warn('Read', '//Users/alex/*')).toBeUndefined()
    expect(warn('WebFetch', 'domain:example.com')).toBeUndefined()
  })
  it('joins the warnings of a card, once each, and says nothing for a narrow offer', () => {
    expect(
      alwaysToolWarning([
        { tool: 'Bash', content: 'python:*' },
        { tool: 'Bash', content: 'python3:*' },
        { tool: 'Bash', content: 'bash:*' },
      ]),
    ).toBe('Always allow lets the agent run ANY Python command; Always allow lets the agent run ANY shell command')
    expect(alwaysToolWarning([{ tool: 'Bash', content: 'git status' }])).toBeUndefined()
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
  it('is a trust key, so no config card carries it', () => {
    expect(CONFIG_TRUST_KEYS).toContain('always_allow_tools')
  })
  it("is open to the owner's phone patch and closed to the agent", () => {
    expect(CONFIG_PATCH_ALLOWLIST).toContain('always_allow_tools')
    expect(AGENT_CONFIG_ALLOWLIST).not.toContain('always_allow_tools')
  })
})
