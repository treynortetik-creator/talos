// The shared SDK contracts (src/sdk-host.ts): what a valid shape is, and that a wrong one is refused.
import { describe, expect, it } from 'vitest'
import { SdkApprovalDecision, SdkPermissionAnswer, SdkPermissionAsk } from '../src/index.ts'

const ask = { requestId: 'req_1', thread: 'main', tool: 'Bash', input: { command: 'ls' }, kind: 'approval' }
const q = { id: 'q1', header: 'Pick', question: 'Which one?', options: [{ label: 'A', description: 'first' }] }

describe('SdkPermissionAsk', () => {
  it('is keyed by requestId: toolUseId is optional, requestId is not', () => {
    expect(SdkPermissionAsk.safeParse(ask).success).toBe(true)
    expect(SdkPermissionAsk.safeParse({ ...ask, toolUseId: 'toolu_1' }).success).toBe(true)
    const { requestId: _r, ...noKey } = ask
    expect(SdkPermissionAsk.safeParse({ ...noKey, toolUseId: 'toolu_1' }).success).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, requestId: '' }).success).toBe(false)
  })
  it('carries the SDK safety and display fields through', () => {
    const r = SdkPermissionAsk.parse({
      ...ask,
      suppressAlwaysAllowRule: true,
      defaultToNo: true,
      matchedAskRule: { source: 'userSettings', toolName: 'Bash', ruleContent: 'rm *' },
      mcpServer: { name: 'files', source: 'project' },
      title: 'Claude wants to run ls',
      displayName: 'Run command',
      description: 'in /home/alex',
      decisionReason: 'safety check',
      blockedPath: '/home/alex/.ssh',
      agentId: 'agent_1',
    })
    expect(r.suppressAlwaysAllowRule).toBe(true)
    expect(r.defaultToNo).toBe(true)
    expect(r.matchedAskRule?.ruleContent).toBe('rm *')
    expect(r.mcpServer).toEqual({ name: 'files', source: 'project' })
    expect(r.blockedPath).toBe('/home/alex/.ssh')
  })
  it('refuses a kind it does not know, a bad thread id and an over-long question list', () => {
    expect(SdkPermissionAsk.safeParse({ ...ask, kind: 'telepathy' }).success).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, thread: 'All' }).success).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, thread: 'all' }).success).toBe(false)
    expect(
      SdkPermissionAsk.safeParse({ ...ask, questions: Array.from({ length: 50 }, () => ({ ...q, options: [] })) })
        .success,
    ).toBe(false)
    expect(SdkPermissionAsk.safeParse({ ...ask, defaultToNo: 'yes' }).success).toBe(false)
  })
})

describe('SdkPermissionAnswer', () => {
  it('carries the requestId it answers, and takes the four decisions', () => {
    for (const decision of ['accept', 'acceptForSession', 'decline', 'cancel'])
      expect(SdkPermissionAnswer.safeParse({ requestId: 'req_1', decision }).success).toBe(true)
    expect(SdkApprovalDecision.options).toEqual(['accept', 'acceptForSession', 'decline', 'cancel'])
    expect(SdkPermissionAnswer.safeParse({ decision: 'accept' }).success).toBe(false)
  })
  it('refuses a decision it does not know (acceptAlways is not offered) and non-text feedback', () => {
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'acceptAlways' }).success).toBe(false)
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'yes' }).success).toBe(false)
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r' }).success).toBe(false)
    expect(SdkPermissionAnswer.safeParse({ requestId: 'r', decision: 'accept', feedback: 5 }).success).toBe(false)
  })
})
