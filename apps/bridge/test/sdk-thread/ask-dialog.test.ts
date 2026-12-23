// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { expect, test } from 'bun:test'
import {
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
  userDialogResult,
} from '../../src/sdk-thread/ask-dialog.ts'

const payload = { sessionAgeMinutes: 90, estimatedTokens: 120_000 }
const resume = { dialogKind: 'resume_return', payload, idleCompaction: 'suggest' }
const question = formatClaudeResumeCompactionQuestion({ ageMinutes: 90, estimatedTokens: 120_000 })

test('chooses compact, never, or continue from the owner reply', () => {
  expect(userDialogResult({ ...resume, answers: { [question]: CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER } })).toEqual({
    behavior: 'completed',
    result: 'compact',
  })
  expect(userDialogResult({ ...resume, answers: { [question]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER } })).toEqual({
    behavior: 'completed',
    result: 'never',
  })
  expect(userDialogResult({ ...resume, answers: { [question]: 'Keep full history' } })).toEqual({
    behavior: 'completed',
    result: 'continue',
  })
})

test('cancels unknown or unanswered dialogs and continues when idle compaction is off', () => {
  expect(userDialogResult({ ...resume, dialogKind: 'new_dialog' })).toEqual({ behavior: 'cancelled' })
  expect(userDialogResult({ ...resume, answers: undefined })).toEqual({ behavior: 'cancelled' })
  expect(userDialogResult({ ...resume, idleCompaction: 'off' })).toEqual({ behavior: 'completed', result: 'continue' })
})
