// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts @ a22a4f9bba
import {
  clipUnits,
  SDK_ASK_OPTIONS_MAX,
  SDK_ASK_QUESTIONS_MAX,
  type SdkPermissionAskT,
  SdkQuestion,
  type SdkQuestionT,
} from '@talos-app/protocol'
import type { AskedQuestion } from '../permission/question.ts'
import { NO_ANSWER_YET } from '../permission/question-words.ts'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const questionTextMax = SdkQuestion.shape.question.maxLength ?? 2000
const optionShape = SdkQuestion.shape.options.element.shape
const optionLabelMax = optionShape.label.maxLength ?? 2000
const optionDescriptionMax = optionShape.description.maxLength ?? 2000
const previewMax = optionShape.preview.unwrap().maxLength ?? 8000

function userInputOptions(input: unknown): SdkQuestionT['options'] {
  if (!Array.isArray(input)) return []
  const options: SdkQuestionT['options'] = []
  for (const option of input) {
    if (!isRecord(option)) continue
    const label = typeof option.label === 'string' ? option.label.trim() : ''
    if (label.length === 0) continue
    const description = typeof option.description === 'string' ? option.description.trim() : ''
    options.push({
      label: clipUnits(label, optionLabelMax),
      description: clipUnits(description || label, optionDescriptionMax),
      ...(typeof option.preview === 'string' ? { preview: clipUnits(option.preview, previewMax) } : {}),
    })
    if (options.length === SDK_ASK_OPTIONS_MAX) break
  }
  return options
}

export function userInputQuestions(input: unknown): SdkQuestionT[] {
  const value = isRecord(input) && input.type === 'record' ? input.value : input
  const questions = isRecord(value) ? value.questions : undefined
  if (!Array.isArray(questions)) return []
  const result: SdkQuestionT[] = []
  for (const [index, record] of questions.entries()) {
    if (!isRecord(record)) continue
    const raw = typeof record.question === 'string' ? record.question : ''
    const question = raw.trim()
    if (question.length === 0) continue
    const header =
      typeof record.header === 'string' && record.header.trim().length > 0
        ? record.header.trim()
        : `Question ${index + 1}`
    result.push({
      // the answer is keyed by the question exactly as the agent wrote it: two that differ only by spaces stay two
      id: clipUnits(raw, SdkQuestion.shape.id.maxLength ?? questionTextMax),
      header: clipUnits(header, SdkQuestion.shape.header.maxLength ?? questionTextMax),
      question: clipUnits(question, questionTextMax),
      options: userInputOptions(record.options),
      multiSelect: record.multiSelect === true,
    })
    if (result.length === SDK_ASK_QUESTIONS_MAX) break
  }
  return result
}

export function sdkUserInputAnswers(answers: Readonly<Record<string, unknown>>): Record<string, string> {
  const entries: Array<[string, string]> = []
  for (const [question, answer] of Object.entries(answers)) {
    if (Array.isArray(answer))
      entries.push([question, answer.filter((value): value is string => typeof value === 'string').join(', ')])
    else if (typeof answer === 'string') entries.push([question, answer])
  }
  return Object.fromEntries(entries)
}

const INCLUDE = 'Include'
const SKIP = 'Skip'
const NO_ADDITIONAL_ANSWER = 'No additional answer'

/**
 * The existing builder takes a question and button labels and adds Other. It has no separate header, option description,
 * preview, or initial selection. One single-choice card per option keeps multi-select answers possible.
 */
export function questionCardFromAsk(ask: SdkPermissionAskT): AskedQuestion[] {
  if (ask.kind !== 'user_input') return []
  const cards: AskedQuestion[] = []
  for (const question of ask.questions ?? userInputQuestions(ask.input)) {
    if (!question.multiSelect) {
      cards.push({
        question: question.question,
        options: question.options.map((option) => option.label),
        ...(question.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
      })
      continue
    }
    for (const option of question.options) {
      cards.push({ question: `Include ${option.label}? ${question.question}`, options: [INCLUDE, SKIP] })
    }
    if (question.allowCustomAnswer !== false)
      cards.push({ question: question.question, options: [NO_ADDITIONAL_ANSWER] })
  }
  return cards
}

type CardAnswers = Readonly<Partial<Record<number, string>>>

/**
 * The existing question handler keys its replies by the card's position. Rebuild the SDK's question-keyed answers. A question is answered
 * only when EVERY card of it was: one card left unanswered (NO_ANSWER_YET, or none at all) makes the whole question NO_ANSWER_YET, as the pane
 * hook sends it, and no selection is ever built from part of a question's cards.
 */
export function answersFromCard(
  cardAnswer: CardAnswers,
  questions: readonly SdkQuestionT[],
): Record<string, string | string[]> {
  const answers: Array<[string, string | string[]]> = []
  let card = 0
  const read = () => {
    const answer = cardAnswer[card++]
    return answer === NO_ANSWER_YET ? undefined : answer
  }
  for (const question of questions) {
    if (!question.multiSelect) {
      answers.push([question.id, read() ?? NO_ANSWER_YET])
      continue
    }
    const options = question.options.map((option) => [option, read()] as const)
    const extra = question.allowCustomAnswer !== false ? read() : undefined
    if (
      options.some(([, answer]) => answer === undefined) ||
      (question.allowCustomAnswer !== false && extra === undefined)
    ) {
      answers.push([question.id, NO_ANSWER_YET])
      continue
    }
    const selected: string[] = []
    for (const [option, answer] of options) {
      if (answer === INCLUDE) selected.push(option.label)
      else if (answer !== SKIP && answer !== undefined) selected.push(answer)
    }
    if (extra !== undefined && extra !== NO_ADDITIONAL_ANSWER) selected.push(extra)
    answers.push([question.id, selected])
  }
  return Object.fromEntries(answers)
}

/** Did the owner answer any question fully? (None: the agent is told, in the pane hook's words, to carry on and ask again.) */
export const anyAnswered = (answers: Readonly<Record<string, unknown>>): boolean =>
  Object.values(answers).some((a) => a !== NO_ANSWER_YET)
