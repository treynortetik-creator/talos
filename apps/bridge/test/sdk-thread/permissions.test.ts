// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); accept and cancel cases are new
import { describe, expect, it } from 'bun:test'
import { permissionResultFromDecision } from '../../src/sdk-thread/permissions.ts'

describe('permissionResultFromDecision', () => {
  it('allows a plain accept once, with no standing permission update', () => {
    const result = permissionResultFromDecision({
      toolName: 'Bash',
      decision: 'accept',
      toolInput: { command: 'make' },
      toolUseID: 'tool-0',
      suggestions: [
        { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'localSettings' },
      ],
    })
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'make' },
      toolUseID: 'tool-0',
      decisionClassification: 'user_temporary',
    })
    expect('updatedPermissions' in result).toBe(false)
  })

  it('allows a plan once when a session answer has no permission updates', () => {
    const result = permissionResultFromDecision({
      toolName: 'ExitPlanMode',
      decision: 'acceptForSession',
      toolInput: { plan: 'Group the photos by month.' },
      toolUseID: 'plan',
      suggestions: [],
    })
    expect(result).toMatchObject({ behavior: 'allow', decisionClassification: 'user_temporary' })
    expect(result).not.toHaveProperty('updatedPermissions')
  })

  it('cancel denies and interrupts the turn', () => {
    const result = permissionResultFromDecision({
      toolName: 'Bash',
      decision: 'cancel',
      toolInput: {},
      toolUseID: 'tool-c',
    })
    expect(result).toEqual({
      behavior: 'deny',
      message: 'User cancelled tool execution.',
      toolUseID: 'tool-c',
      decisionClassification: 'user_reject',
      interrupt: true,
    })
  })

  // an explicit user refusal must stay user_reject, not a tool failure
  it('keeps explicit user refusals classified as user_reject', () => {
    const result = permissionResultFromDecision({
      toolName: 'Bash',
      decision: 'decline',
      toolInput: { command: 'make' },
      toolUseID: 'denied-build',
    })
    expect(result.behavior).toBe('deny')
    if (result.behavior !== 'deny') return
    expect(result.decisionClassification).toBe('user_reject')
    expect(result.message).toBe('User declined tool execution.')
    expect(result.interrupt).toBeUndefined()

    // bare feedback read to Claude as a tool error, not the user's words
    const withFeedback = permissionResultFromDecision({
      toolName: 'Bash',
      decision: 'decline',
      toolInput: { command: 'make' },
      toolUseID: 'denied-build',
      feedback: '  Use the dry-run flag first. ',
    })
    expect(withFeedback.behavior).toBe('deny')
    if (withFeedback.behavior !== 'deny') return
    expect(withFeedback.decisionClassification).toBe('user_reject')
    expect(withFeedback.message).toBe('The user declined this tool call and said:\nUse the dry-run flag first.')
  })

  it('forces suggested permission updates to session scope', () => {
    const result = permissionResultFromDecision({
      toolName: 'Bash',
      decision: 'acceptForSession',
      toolInput: { command: 'git status' },
      toolUseID: 'tool-1',
      suggestions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
          behavior: 'allow',
          destination: 'localSettings',
        },
      ],
    })
    expect(result.behavior).toBe('allow')
    if (result.behavior !== 'allow') return
    expect(result.decisionClassification).toBe('user_permanent')
    expect(result.updatedPermissions).toEqual([
      {
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
        behavior: 'allow',
        destination: 'session',
      },
    ])

    // Under an administrator's ceiling a suggested mode switch is dropped; the rule stays.
    const managed = permissionResultFromDecision({
      toolName: 'Edit',
      decision: 'acceptForSession',
      toolInput: {},
      toolUseID: 'tool-2',
      managedCeiling: true,
      suggestions: [
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
        { type: 'addRules', rules: [{ toolName: 'Edit' }], behavior: 'allow', destination: 'session' },
      ],
    })
    expect(managed.behavior === 'allow' ? managed.updatedPermissions : undefined).toEqual([
      { type: 'addRules', rules: [{ toolName: 'Edit' }], behavior: 'allow', destination: 'session' },
    ])
  })

  it('adds a whole-tool session rule when Claude offers no suggestion', () => {
    const result = permissionResultFromDecision({
      toolName: 'mcp__example__custom_tool',
      decision: 'acceptForSession',
      toolInput: {},
      toolUseID: 'tool-2',
    })
    expect(result.behavior).toBe('allow')
    if (result.behavior !== 'allow') return
    expect(result.updatedPermissions).toEqual([
      {
        type: 'addRules',
        rules: [{ toolName: 'mcp__example__custom_tool' }],
        behavior: 'allow',
        destination: 'session',
      },
    ])
  })
})
