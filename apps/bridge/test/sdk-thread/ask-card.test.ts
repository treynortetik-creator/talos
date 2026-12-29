// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { describe, expect, test } from 'bun:test'
import type { SdkPermissionAskT } from '@talos-app/protocol'
import { approvalPresentation, describeSuggestions } from '../../src/sdk-thread/ask-card.ts'

const ask = (fields: Partial<SdkPermissionAskT> = {}): SdkPermissionAskT => ({
  requestId: 'request-1',
  thread: 'general',
  kind: 'approval',
  tool: 'Bash',
  input: {},
  ...fields,
})

describe('approval card words', () => {
  test('makes decline the default without adding a standing grant when suppressed', () => {
    const presentation = (suppressAlwaysAllowRule: boolean) =>
      approvalPresentation({
        permissionMode: 'default',
        prompt: 'Run make?',
        ask: ask({ defaultToNo: true, suppressAlwaysAllowRule }),
      }).options
    expect(presentation(true)).toContainEqual(expect.objectContaining({ decision: 'decline', default: true }))
    expect(presentation(false)?.map((o) => o.decision)).toContain('acceptForSession')
    expect(presentation(true)?.map((o) => o.decision)).not.toContain('acceptForSession')
  })
})

describe('permission suggestions', () => {
  test.each([
    { type: 'addDirectories', directories: ['~/.claude'] },
    { type: 'removeDirectories', directories: ['/Users/alex/.ssh/config'] },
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
})
