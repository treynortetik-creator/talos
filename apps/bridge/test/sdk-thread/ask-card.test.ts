// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { describe, expect, test } from 'bun:test'
import { describeSuggestions } from '../../src/sdk-thread/ask-card.ts'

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
