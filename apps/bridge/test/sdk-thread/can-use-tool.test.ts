// can-use-tool.ts on its own: the shadowed-warning wrapper (the SDK's one noisy warning is dropped, others pass, the emitter is put
// back), the card's warnings on what the CLI suggested, and that an answer allows exactly those suggestions.
import { describe, expect, it } from 'bun:test'
import {
  createToolAsks,
  type ToolAsk,
  type ToolAskContext,
  warningsFor,
  withoutCanUseToolShadowedWarning,
} from '../../src/sdk-thread/can-use-tool.ts'
import { toSessionPermissionUpdates } from '../../src/sdk-thread/permissions.ts'

describe('withoutCanUseToolShadowedWarning', () => {
  it('drops the shadowed warning, passes others, and restores the emitter', () => {
    const real = process.emitWarning
    const got: string[] = []
    process.emitWarning = ((w: string) => void got.push(w)) as typeof process.emitWarning
    try {
      const wrapped = process.emitWarning
      withoutCanUseToolShadowedWarning(() => {
        process.emitWarning('shadowed', { code: 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED' })
        process.emitWarning('other', { code: 'SOMETHING_ELSE' })
      })
      expect(got).toEqual(['other'])
      expect(process.emitWarning).toBe(wrapped)
      expect(() =>
        withoutCanUseToolShadowedWarning(() => {
          throw new Error('x')
        }),
      ).toThrow('x')
      expect(process.emitWarning).toBe(wrapped)
    } finally {
      process.emitWarning = real
    }
  })
})

const CTX: ToolAskContext = { cwd: () => '/home/alex/proj', userHome: '/home/alex', talosHome: '/home/alex/.talos-app' }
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
  it('says nothing for a plain read rule or a folder of the project', () => {
    expect(warningsFor([rule('Read', '/src/**'), dirs('/home/alex/proj/data')], CTX)).toEqual([])
  })

  it('flags a Bash rule, bare or with a command', () => {
    expect(warningsFor([rule('Bash', 'git status:*')], CTX)).toEqual(['A shell command rule is added.'])
    expect(warningsFor([rule('Bash')], CTX)).toEqual(['Every shell command would be allowed.'])
  })

  it('flags a mode change and a rule replacement', () => {
    const mode = { type: 'setMode', mode: 'bypassPermissions', destination: 'session' } as never
    const replace = {
      type: 'replaceRules',
      rules: [{ toolName: 'Read' }],
      behavior: 'allow',
      destination: 'session',
    } as never
    expect(warningsFor([mode, replace], CTX)).toEqual([
      'This changes the permission mode to bypassPermissions.',
      "This replaces the session's permission rules.",
    ])
  })

  it('flags a folder or a rule that reaches the Claude settings or the SSH keys, in every way of writing the path', () => {
    const dir =
      'A folder this adds reaches your keys, settings or Talos data (~/.claude, ~/.ssh, ~/.config, the Talos home).'
    const rl =
      'A rule this adds reaches your keys, settings or Talos data (~/.claude, ~/.ssh, ~/.config, the Talos home).'
    for (const d of [
      '/home/alex/.ssh',
      '/home/alex/.claude/x',
      '~/.ssh',
      '/home/alex',
      '/',
      '../.claude',
      '/home/alex/proj/../.ssh/keys',
    ])
      expect(warningsFor([dirs(d)], CTX)).toEqual([dir])
    for (const c of [
      '//home/alex/.config/**',
      '//home/alex/.talos-app/**',
      '//home/alex/.ssh/**',
      '~/.claude/**',
      '../.ssh/id_*',
      '//home/alex/**',
    ])
      expect(warningsFor([rule('Read', c)], CTX)).toEqual([rl])
  })
})

describe('bare allow rules', () => {
  it('warns on a replaceRules allow of a bare file tool too', () => {
    const replace = {
      type: 'replaceRules',
      rules: [{ toolName: 'Write' }],
      behavior: 'allow',
      destination: 'session',
    } as never
    expect(warningsFor([replace], CTX)).toEqual([
      "This replaces the session's permission rules.",
      'Every use of Write would be allowed, on every path, including your keys and settings.',
    ])
  })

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
    expect(seen[0]?.updates).toEqual(want as never) // the card shows the list the answer returns
    expect(asks.answer('toolu_a', seen[0]?.nonce ?? '', 'acceptForSession')).toBe(true)
    const out = (await answer) as { behavior: string; updatedPermissions?: unknown[] }
    expect(out.behavior).toBe('allow')
    expect(out.updatedPermissions).toEqual(want)
    expect(out.updatedPermissions).toEqual(seen[0]?.updates) // the ask and the answer carry the same list
    expect(out.updatedPermissions).toEqual(toSessionPermissionUpdates('Bash', sug as never))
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
