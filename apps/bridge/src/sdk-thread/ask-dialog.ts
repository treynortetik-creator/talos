// Ported from T3 Code (MIT) packages/shared/src/claudeCompaction.ts @ a22a4f9bba
// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts @ a22a4f9bba
import { stripVTControlCharacters } from 'node:util'
import { clipUnits, type SdkQuestionT } from '@talos-app/protocol'

/** Adapter and client match these dialog strings; reword them only here. */
export const CLAUDE_RESUME_COMPACTION_NEVER_ANSWER = "Don't ask again"
export const CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER = 'Compact and continue'

export function formatClaudeResumeCompactionQuestion(input: {
  readonly ageMinutes: number
  readonly estimatedTokens: number
}): string {
  const ageLabel =
    input.ageMinutes >= 60 ? `${Math.floor(input.ageMinutes / 60)}h ${input.ageMinutes % 60}m` : `${input.ageMinutes}m`
  return `This session is ${ageLabel} old and uses ${input.estimatedTokens.toLocaleString('en-US')} tokens. Compact it before continuing?`
}

const CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN =
  /^This session is (\d+h \d+m|\d+m) old and uses \d{1,3}(?:,\d{3})* tokens\. Compact it before continuing\?$/u

export function isClaudeResumeCompactionQuestion(question: string): boolean {
  return CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN.test(question)
}

/**
 * The session age from an answered resume question whose answer was to compact, or null. Answers
 * are keyed by question id, and the id may itself be the question text.
 */
export function claudeResumeCompactionAge(questionAnswer: {
  readonly questionTextById?: Readonly<Record<string, string>> | undefined
  readonly answers: Readonly<Record<string, unknown>>
}): string | null {
  for (const [id, answer] of Object.entries(questionAnswer.answers)) {
    const age = CLAUDE_RESUME_COMPACTION_QUESTION_PATTERN.exec(questionAnswer.questionTextById?.[id] ?? id)?.[1]
    const chosen = Array.isArray(answer) ? answer : [answer]
    if (age !== undefined && chosen.includes(CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER)) return age
  }
  return null
}

/**
 * Context size below which T3 does not suggest or run a Claude compaction:
 * the stale-thread Compact chip and idle compaction. Matches Claude Code's
 * idleCompaction default of 200K.
 */
export const COMPACTION_SUGGESTION_MIN_TOKENS = 200_000

const nonnegativeInteger = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0

export function resumeReturnQuestion(payload?: Readonly<Record<string, unknown>>): SdkQuestionT {
  const question = formatClaudeResumeCompactionQuestion({
    ageMinutes: nonnegativeInteger(payload?.sessionAgeMinutes),
    estimatedTokens: nonnegativeInteger(payload?.estimatedTokens),
  })
  return {
    id: question,
    header: 'Resume session',
    question,
    options: [
      {
        label: CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
        description: 'Resume with a summary and use fewer tokens.',
      },
      {
        label: 'Keep full history',
        description: 'Resume without changing the conversation.',
      },
      {
        label: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
        description: 'Keep full history and skip future resume prompts.',
      },
    ],
    multiSelect: false,
    allowCustomAnswer: false,
  }
}

type UserDialogResult = { behavior: 'cancelled' } | { behavior: 'completed'; result: 'compact' | 'never' | 'continue' }

export function userDialogResult(input: {
  readonly dialogKind: string
  readonly payload?: Readonly<Record<string, unknown>> | undefined
  readonly idleCompaction?: string | undefined
  readonly answers?: Readonly<Record<string, unknown>> | undefined
}): UserDialogResult {
  if (input.dialogKind !== 'resume_return') return { behavior: 'cancelled' }
  if (input.idleCompaction === 'off') return { behavior: 'completed', result: 'continue' }
  if (input.answers === undefined) return { behavior: 'cancelled' }

  const answer = input.answers[resumeReturnQuestion(input.payload).id]
  if (answer === CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER) return { behavior: 'completed', result: 'compact' }
  if (answer === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER) return { behavior: 'completed', result: 'never' }
  return { behavior: 'completed', result: 'continue' }
}

export function dialogCancelLine(dialogKind: string): string {
  const kind = clipUnits(stripVTControlCharacters(dialogKind).replace(/\s+/gu, ' ').trim(), 64)
  return `Cancelled unsupported dialog ${kind || '(unnamed)'}.`
}
