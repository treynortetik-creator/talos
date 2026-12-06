// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { expect, test } from 'bun:test'
import { SdkQuestion } from '@talos-app/protocol'
import {
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  COMPACTION_SUGGESTION_MIN_TOKENS,
  claudeResumeCompactionAge,
  dialogCancelLine,
  formatClaudeResumeCompactionQuestion,
  isClaudeResumeCompactionQuestion,
  resumeReturnQuestion,
  userDialogResult,
} from '../../src/sdk-thread/ask-dialog.ts'

const payload = { sessionAgeMinutes: 90, estimatedTokens: 120_000 }
const resume = { dialogKind: 'resume_return', payload, idleCompaction: 'suggest' }
const question = formatClaudeResumeCompactionQuestion({ ageMinutes: 90, estimatedTokens: 120_000 })

test('offers the resume question with the formatted age and token count', () => {
  expect(question).toBe('This session is 1h 30m old and uses 120,000 tokens. Compact it before continuing?')
  expect(resumeReturnQuestion(payload)).toEqual({
    id: question,
    header: 'Resume session',
    question,
    options: [
      { label: 'Compact and continue', description: 'Resume with a summary and use fewer tokens.' },
      { label: 'Keep full history', description: 'Resume without changing the conversation.' },
      { label: "Don't ask again", description: 'Keep full history and skip future resume prompts.' },
    ],
    multiSelect: false,
    allowCustomAnswer: false,
  })
  expect(SdkQuestion.parse(resumeReturnQuestion(payload)).id).toBe(question)
  expect(COMPACTION_SUGGESTION_MIN_TOKENS).toBe(200_000)
})

test('recovers the age only when a resume prompt was answered with compact', () => {
  expect(isClaudeResumeCompactionQuestion(question)).toBe(true)
  expect(isClaudeResumeCompactionQuestion('Compact now?')).toBe(false)
  expect(claudeResumeCompactionAge({ answers: { [question]: CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER } })).toBe('1h 30m')
  expect(
    claudeResumeCompactionAge({
      questionTextById: { first: question },
      answers: { first: [CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER] },
    }),
  ).toBe('1h 30m')
  expect(claudeResumeCompactionAge({ answers: { [question]: 'Keep full history' } })).toBeNull()
})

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

test('floors valid numbers and maps invalid or negative payload values to zero', () => {
  for (const data of [
    {},
    { sessionAgeMinutes: Number.NaN, estimatedTokens: Number.POSITIVE_INFINITY },
    { sessionAgeMinutes: -90, estimatedTokens: -1000 },
    { sessionAgeMinutes: '90', estimatedTokens: '120000' },
  ]) {
    const result = SdkQuestion.parse(resumeReturnQuestion(data))
    expect(result.question).toBe('This session is 0m old and uses 0 tokens. Compact it before continuing?')
  }
  expect(resumeReturnQuestion({ sessionAgeMinutes: 7.9, estimatedTokens: 1010.9 }).question).toBe(
    'This session is 7m old and uses 1,010 tokens. Compact it before continuing?',
  )
})

test('names the unknown dialog kind on one audit line, with a safe 64-unit limit', () => {
  const kind = `${'x'.repeat(63)}😀unshown`
  const line = dialogCancelLine(kind)
  expect(line).toContain('x'.repeat(63))
  expect(line).not.toContain('😀')
  expect(line).not.toContain('unshown')
  expect(dialogCancelLine('future\nkind').split('\n')).toHaveLength(1)
})
