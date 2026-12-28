// can-use-tool.ts on its own: the shadowed-warning wrapper (the SDK's one noisy warning is dropped, others pass, the emitter is put
// back), the card's warnings on what the CLI suggested, and that an answer allows exactly those suggestions.
import { describe, expect, it } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createToolAsks, type ToolAsk, type ToolAskContext, warningsFor } from '../../src/sdk-thread/can-use-tool.ts'
import { tempHome } from '../helpers.ts'

const CTX: ToolAskContext = {
  cwd: () => '/Users/alex/proj',
  userHome: '/Users/alex',
  talosHome: '/Users/alex/.talos-app',
}
const rule = (toolName: string, ruleContent?: string) =>
  ({
    type: 'addRules',
    rules: [{ toolName, ...(ruleContent === undefined ? {} : { ruleContent }) }],
    behavior: 'allow',
    destination: 'localSettings',
  }) as never
const dirs = (...directories: string[]) =>
  ({ type: 'addDirectories', directories, destination: 'localSettings' }) as never

describe('warningsFor: notes for the card, nothing refused', () => {
  it('flags a Bash rule, bare or with a command', () => {
    expect(warningsFor([rule('Bash', 'git status:*')], CTX)).toEqual(['A shell command rule is added.'])
    expect(warningsFor([rule('Bash')], CTX)).toEqual(['Every shell command would be allowed.'])
  })

  it('flags a folder or a rule that reaches the Claude settings or the SSH keys, in every way of writing the path', () => {
    const dir =
      'A folder this adds reaches your keys, settings or Talos data (~/.claude, ~/.ssh, ~/.config, the Talos home).'
    const rl =
      'A rule this adds reaches your keys, settings or Talos data (~/.claude, ~/.ssh, ~/.config, the Talos home).'
    for (const d of [
      '/Users/alex/.ssh',
      '/Users/alex/.claude/x',
      '~/.ssh',
      '/Users/alex',
      '/',
      '../.claude',
      '/Users/alex/proj/../.ssh/keys',
    ])
      expect(warningsFor([dirs(d)], CTX)).toEqual([dir])
    for (const c of [
      '//Users/alex/.config/**',
      '//Users/alex/.talos-app/**',
      '//Users/alex/.ssh/**',
      '~/.claude/**',
      '../.ssh/id_*',
      '//Users/alex/**',
    ])
      expect(warningsFor([rule('Read', c)], CTX)).toEqual([rl])
  })
})

describe('bare allow rules', () => {
  it('warns on a bare allow rule of any tool that is not read-only, and plainly for a file tool', () => {
    expect(warningsFor([rule('Write')], CTX)).toEqual([
      'Every use of Write would be allowed, on every path, including your keys and settings.',
    ])
    for (const t of ['Edit', 'MultiEdit', 'NotebookEdit'])
      expect(warningsFor([rule(t)], CTX)[0]).toContain('on every path')
    for (const t of ['WebFetch', 'PowerShell', 'Monitor', 'mcp__srv__do'])
      expect(warningsFor([rule(t)], CTX)).toEqual([`Every use of ${t} would be allowed.`])
    for (const t of ['Read', 'Glob', 'Grep', 'LS']) expect(warningsFor([rule(t)], CTX)).toEqual([])
  })
})

it('identifies a tool use denied before it can open an approval card', async () => {
  const seen: ToolAsk[] = []
  const asks = createToolAsks({ ask: (a) => void seen.push(a), withdrawn: () => undefined }, 'trip', () => true, CTX)
  const answer = await asks.canUseTool(
    'Bash',
    {},
    { signal: AbortSignal.abort(), requestId: 'request-1', toolUseID: 'toolu_cancelled' },
  )
  expect(answer).toMatchObject({ behavior: 'deny', toolUseID: 'toolu_cancelled' })
  expect(seen).toEqual([])
  expect(asks.pending()).toEqual([])
})

it('a reply behind a call in the same step waits for its card, and does not go out after a no; one before it does', async () => {
  const seen: ToolAsk[] = []
  const asks = createToolAsks({ ask: (a) => void seen.push(a), withdrawn: () => undefined }, 'trip', () => true, CTX)
  for (const decision of ['decline', 'accept'] as const) {
    const content = ['early', 'write', 'done'].map((id) => ({ type: 'tool_use', id }))
    asks.noteStep({ type: 'assistant', message: { id: decision, content } } as never)
    void asks.canUseTool('Write', {}, { signal: new AbortController().signal, toolUseID: 'write' } as never)
    const reply = asks.refusedBefore('done')
    expect(await asks.refusedBefore('early')).toBe(false)
    expect(await Promise.race([reply, new Promise((r) => setTimeout(r, 1, 'waits'))])).toBe('waits')
    asks.answer('write', seen.at(-1)?.nonce ?? '', decision)
    expect(await reply).toBe(decision === 'decline')
  }
})

describe('the answer allows exactly what the CLI suggested', () => {
  const ask = (suggestions: unknown[], tool = 'Bash') => {
    const seen: ToolAsk[] = []
    const asks = createToolAsks({ ask: (a) => void seen.push(a), withdrawn: () => undefined }, 'trip', () => true, CTX)
    const input = { command: 'git status' }
    const answer = asks.canUseTool(tool, input, {
      signal: new AbortController().signal,
      toolUseID: 'toolu_a',
      suggestions,
    } as never)
    return { asks, seen, answer }
  }

  it('passes setMode, replaceRules, a bare Bash rule and any directory through to the SDK, as T3 does, and warns about them', async () => {
    const sug = [
      { type: 'setMode', mode: 'bypassPermissions', destination: 'userSettings' },
      rule('Bash'),
      dirs('/'),
      { type: 'replaceRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination: 'userSettings' },
    ]
    const { asks, seen, answer } = ask(sug)
    const want = sug.map((u) => ({ ...u, destination: 'session' }))
    expect(seen[0]?.updates).toEqual(want as never)
    expect(seen[0]?.warnings.length).toBe(4)
    expect(asks.answer('toolu_a', seen[0]?.nonce ?? '', 'acceptForSession')).toBe(true)
    const out = (await answer) as { behavior: string; updatedPermissions?: unknown[] }
    expect(out.behavior).toBe('allow')
    expect(out.updatedPermissions).toEqual(want)
  })

  it('with no suggestion, "for the session" adds T3’s tool rule, and the ask shows it', async () => {
    const { asks, seen, answer } = ask([], 'Read')
    const want = [{ type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination: 'session' }]
    expect(seen[0]?.updates).toEqual(want as never)
    asks.answer('toolu_a', seen[0]?.nonce ?? '', 'acceptForSession')
    expect(((await answer) as { updatedPermissions?: unknown }).updatedPermissions).toEqual(want)
  })

  it('a plain accept adds nothing', async () => {
    const { asks, seen, answer } = ask([rule('Bash', 'git status:*')])
    asks.answer('toolu_a', seen[0]?.nonce ?? '', 'accept')
    expect(((await answer) as { updatedPermissions?: unknown }).updatedPermissions).toBeUndefined()
  })
})

describe('which asks count as a question to the owner (R1-2)', () => {
  const open = (tool: string, input: Record<string, unknown> = {}) => {
    const asks = createToolAsks({ ask: () => undefined, withdrawn: () => undefined }, 'trip', () => true, CTX)
    const answer = asks.canUseTool(tool, input, { signal: new AbortController().signal, toolUseID: 'toolu_q' } as never)
    return { asks, answer }
  }
  const QUESTION = {
    questions: [
      {
        header: 'Boat',
        question: 'Which boat?',
        options: [
          { label: 'Red', description: 'the red one' },
          { label: 'Blue', description: 'the blue one' },
        ],
        multiSelect: false,
      },
    ],
  }

  it('a card for a tool approval is not a question: it does not count as an answer', async () => {
    const { asks, answer } = open('Bash', { command: 'git status' })
    expect(asks.pending()).toEqual(['toolu_q']) // the card is up
    expect(asks.takeRaised()).toBe(false)
    asks.withdrawAll()
    await answer
  })
  it('an AskUserQuestion and a plan are questions; the flag is read once', async () => {
    for (const [tool, input] of [
      ['AskUserQuestion', QUESTION],
      ['ExitPlanMode', {}],
    ] as const) {
      const { asks, answer } = open(tool, input as Record<string, unknown>)
      expect(asks.takeRaised()).toBe(true)
      expect(asks.takeRaised()).toBe(false)
      asks.withdrawAll()
      await answer
    }
  })
})

it('a project reads its own thread without a card; another thread, more in the call, an ask rule or no project still asks', () => {
  const asked = (input: object, more: object = {}, project = true) => {
    const sink = { ask: () => undefined, withdrawn: () => undefined }
    const asks = createToolAsks(sink, 'trip', () => true, { ...CTX, project: () => project })
    const options = { signal: new AbortController().signal, toolUseID: 'q', ...more } as never
    void asks.canUseTool('mcp__talos-app__read_thread', input as Record<string, unknown>, options)
    return asks.pending().length > 0
  }
  const own = { thread_id: 'trip', limit: 20 }
  for (const other of [{ thread_id: 'boat' }, { ...own, older: true }, {}]) expect(asked(other)).toBe(true)
  expect([asked(own), asked(own, { matchedAskRule: {} }), asked(own, {}, false)]).toEqual([false, true, true])
})

const home = tempHome()
const dir = join(home, 'site')
for (const d of ['site', 'notes', '.ssh']) mkdirSync(join(home, d))
for (const f of ['site/old.html', 'notes/n.txt', '.ssh/id']) writeFileSync(join(home, f), 'text')
symlinkSync(join(home, 'notes'), join(dir, 'out'))
symlinkSync(join(home, '.ssh/id'), join(home, 'notes/pic.txt'))
const free = (main: string | undefined, call: string, more: object = {}, project = true, own = '{}') => {
  const [name = '', content] = call.split('=')
  const input = content === undefined ? { command: call } : { file_path: join(dir, name), content }
  const talos = {
    talosHome: join(home, 't'),
    noCard: { main: () => main, settings: () => [own], closed: () => [join(home, 'boat')] },
  }
  const ctx = { ...talos, cwd: () => dir, mode: () => 'default', project: () => project, userHome: home }
  const asks = createToolAsks({ ask() {}, withdrawn() {} }, 'site', () => true, ctx)
  asks.noteFolder('q', dir)
  const options = { signal: new AbortController().signal, toolUseID: 'q', suggestions: [{}], ...more } as never
  void asks.canUseTool(content === undefined ? 'Bash' : 'Write', input, options)
  return asks.pending().length === 0
}
const through = (main: string | undefined, calls: string, project = true) =>
  calls.split(', ').filter((c) => free(main, c, {}, project))
it('on Auto a project makes files and folders in its own folder; on Ask me, unknown or without a project it asks', () => {
  const calls = 'index.html=x, css/a.css=x, mkdir -p pics'
  expect(through('auto', calls)).toEqual(calls.split(', '))
  expect([...through('default', calls), ...through(undefined, calls), ...through('auto', calls, false)]).toEqual([])
})
it('on Auto it asks for what lies outside, runs by itself, steers the agent, empties or deletes', () => {
  const files = '../b.html=x, out/b.html=x, .env=x, CLAUDE.md=x, package.json=x, a.command=x, old.html=, a=#!/bin/sh'
  expect(through('auto', `${files}, rm old.html, mkdir out/a, mkdir a && rm old.html`)).toEqual([])
})
it('a rule of the owner, a hook or a helper always asks', () => {
  for (const more of [{ suggestions: [] }, { decisionReason: 'x' }, { decisionReasonType: 'rule' }, { agentID: 'h' }])
    expect([free('auto', 'a.html=x', more), free('default', 'cat ~/notes/n.txt', more)]).toEqual([false, false])
  expect(free('auto', 'a.html=x', {}, true, '{"permissions":{"ask":["Edit(b.html)"]}}')).toBe(false)
})
it('on Ask me and on Auto only a look goes through, never at a secret, through a link to one, or outside', () => {
  const calls =
    'cat ~/notes/n.txt, ls ~/notes, cat ~/.ssh/id, cat ~/notes/pic.txt, cat /etc/hosts, ls -R ~, cat ~/boat/n.txt, cat ~/notes/pin.txt'
  for (const main of ['default', 'auto']) expect(through(main, calls)).toEqual(['cat ~/notes/n.txt', 'ls ~/notes'])
})
