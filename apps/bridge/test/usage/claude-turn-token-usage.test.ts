// Taken from t3code apps/server/src/provider/TurnTokenUsage.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); Claude cases only, on bun:test.
import { describe, expect, it } from 'bun:test'
import { normalizeClaudeTurnTokenUsage } from '../../src/usage/claude-turn-token-usage.ts'

describe('billable native turn usage', () => {
  it('counts Claude cached input inside total input and bounds thinking output', () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: 'success',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
            output_tokens_details: { thinking_tokens: 25 },
          },
        },
        true,
        'completed',
      ),
    ).toEqual({
      usageStatus: 'complete',
      usageScope: 'main_agent',
      hasSubagents: true,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 20,
    })
  })

  it('does not turn a zeroed Claude crash result into a measured zero-cost turn', () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: 'error_during_execution',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
        },
        false,
        'failed',
      ).usageStatus,
    ).toBe('unavailable')
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: 'success',
          usage: {
            input_tokens: 4,
            output_tokens: 2,
          },
        },
        false,
        'interrupted',
      ),
    ).toMatchObject({ usageStatus: 'partial', inputTokens: 4, outputTokens: 2 })
  })

  it('adds Claude steering segments to the final measured result once', () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: 'success', usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        'completed',
        [{ input_tokens: 4, output_tokens: 2 }],
      ),
    ).toMatchObject({ usageStatus: 'complete', inputTokens: 9, outputTokens: 5 })
  })
})
