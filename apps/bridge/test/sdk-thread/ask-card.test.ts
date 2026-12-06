// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { describe, expect, test } from 'bun:test'
import type { SdkPermissionAskT } from '@talos-app/protocol'
import { approvalPresentation, approvalPrompt, describeSuggestions } from '../../src/sdk-thread/ask-card.ts'

const ask = (fields: Partial<SdkPermissionAskT> = {}): SdkPermissionAskT => ({
  requestId: 'request-1',
  thread: 'general',
  kind: 'approval',
  tool: 'Bash',
  input: {},
  ...fields,
})

describe('approval card words', () => {
  test('uses the command, title, description, reason, then the tool summary', () => {
    const fields = { title: 'Title', description: 'Description', decisionReason: 'Reason' }
    expect(approvalPrompt(ask({ ...fields, input: { command: '  make test  ' } }))).toBe('make test')
    expect(approvalPrompt(ask({ ...fields, input: { command: '  ', cmd: 'fallback' } }))).toBe('Title')
    expect(approvalPrompt(ask({ ...fields, title: ' ' }))).toBe('Description')
    expect(approvalPrompt(ask({ decisionReason: 'Reason' }))).toBe('Reason')
    expect(approvalPrompt(ask({ input: { cmd: 'make', file_path: 'README.md' } }))).toBe('Bash: make')
    expect(approvalPrompt(ask({ tool: 'Read', input: { filePath: 'README.md', filename: 'notes.md' } }))).toBe(
      'Read: notes.md',
    )
    expect(approvalPrompt(ask({ input: { size: 3 } }))).toBe('Bash: {"size":3}')
  })

  test('caps tool summaries without splitting a surrogate pair', () => {
    const prefix = 'x'.repeat(399)
    expect(approvalPrompt(ask({ input: { cmd: `${prefix}😀` } }))).toBe(`Bash: ${prefix}`)
    expect(approvalPrompt(ask({ input: { path: 'p'.repeat(401) } }))).toBe(`Bash: ${'p'.repeat(400)}`)
    const json = approvalPrompt(ask({ input: `${'x'.repeat(396)}😀${'x'.repeat(8)}` }))
    expect(json).toBe(`Bash: ${'x'.repeat(396)}...`)
  })

  test('marks asks that full access could not auto-allow and keeps the CLI reason', () => {
    expect(
      approvalPresentation({
        permissionMode: 'bypassPermissions',
        prompt: 'Run the command?',
        ask: ask({
          decisionReason: '\u001b[33mThe provider requires approval\u001b[39m',
          suppressAlwaysAllowRule: true,
        }),
      }),
    ).toEqual({
      reason: 'The provider requires approval',
      fullAccessOverride: 'provider_check',
      options: [
        { decision: 'decline', label: 'Decline' },
        { decision: 'accept', label: 'Approve' },
      ],
    })
  })

  test('attributes a bypass ask to the matching ask rule', () => {
    expect(
      approvalPresentation({
        permissionMode: 'bypassPermissions',
        prompt: 'Run the command?',
        ask: ask({ matchedAskRule: { source: 'userSettings', toolName: 'Bash', ruleContent: 'make:*' } }),
      }),
    ).toEqual({ fullAccessOverride: 'ask_rule' })
  })

  test('omits a duplicate reason and override outside full access', () => {
    const rule = { source: 'userSettings', toolName: 'Bash' }
    expect(
      approvalPresentation({
        permissionMode: 'default',
        prompt: 'Run make?',
        ask: ask({ decisionReason: 'Run make?', matchedAskRule: rule }),
      }),
    ).toEqual({})
  })

  test('makes decline the default without adding a standing grant when suppressed', () => {
    const presentation = (suppressAlwaysAllowRule: boolean) =>
      approvalPresentation({
        permissionMode: 'default',
        prompt: 'Run make?',
        ask: ask({ defaultToNo: true, suppressAlwaysAllowRule }),
      }).options
    expect(presentation(false)?.[0]).toEqual({ decision: 'decline', label: 'Decline', default: true })
    expect(presentation(false)?.map((option) => option.decision)).toContain('acceptForSession')
    expect(presentation(true)).toEqual([
      { decision: 'decline', label: 'Decline', default: true },
      { decision: 'accept', label: 'Approve' },
    ])
  })
})

describe('permission suggestions', () => {
  test('renders every update kind in order without changing the input', () => {
    const suggestions = [
      { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'git push:*' }] },
      { type: 'replaceRules', behavior: 'ask', rules: [{ toolName: 'Read' }] },
      { type: 'removeRules', behavior: 'deny', rules: [{ toolName: 'Write' }] },
      { type: 'setMode', mode: 'bypassPermissions' },
      { type: 'addDirectories', directories: ['/home/alex/x'] },
      { type: 'removeDirectories', directories: ['/home/alex/y'] },
      { type: 'newKind' },
    ]
    const original = structuredClone(suggestions)
    const result = describeSuggestions(suggestions)
    expect(result.lines).toEqual([
      'Allow Bash(git push:*) for this session',
      'Replace rules for this session: Ask before Read',
      'Remove rules for this session: Deny Write',
      'Switch to bypassPermissions mode',
      'Add folder /home/alex/x',
      'Remove folder /home/alex/y',
      'Apply a permission update for this session',
    ])
    expect(result.warning).toBeDefined()
    expect(result.warning?.split('\n')).toHaveLength(1)
    expect(suggestions).toEqual(original)
  })

  test.each([
    { type: 'addDirectories', directories: ['~/.claude'] },
    { type: 'removeDirectories', directories: ['/home/alex/.ssh/config'] },
    {
      type: 'addRules',
      behavior: 'allow',
      rules: [{ toolName: 'Read', ruleContent: '/Users/alex/.claude/settings.json' }],
    },
    { type: 'removeRules', rules: [{ toolName: 'Shell' }] },
    { type: 'setMode', mode: 'default' },
  ])('warns about sensitive changes: %j', (suggestion) => {
    expect(describeSuggestions([suggestion]).warning).toBeDefined()
  })

  test('does not warn for ordinary changes, lookalike folders or an empty list', () => {
    expect(
      describeSuggestions([
        { type: 'addDirectories', directories: ['/home/alex/.ssh-examples'] },
        { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Read', ruleContent: '/home/alex/x' }] },
      ]).warning,
    ).toBeUndefined()
    expect(describeSuggestions(undefined)).toEqual({ lines: [] })
  })
})
