// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts @ a22a4f9bba
import {
  clipUnits,
  DIALOG_SUBJECT_MAX,
  SDK_ASK_OPTIONS_MAX,
  SDK_ASK_QUESTIONS_MAX,
  type SdkPermissionAskT,
  SdkQuestion,
  type SdkQuestionT,
} from '@talos-app/protocol'
import { distinctLabels } from '../permission/distinct-labels.ts'
import type { AskedQuestion } from '../permission/question.ts'
import { NO_ANSWER_YET } from '../permission/question-words.ts'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const questionTextMax = SdkQuestion.shape.question.maxLength ?? 2000
const optionShape = SdkQuestion.shape.options.element.shape
const optionLabelMax = optionShape.label.maxLength ?? 2000
const optionDescriptionMax = optionShape.description.maxLength ?? 2000
const previewMax = optionShape.preview.unwrap().maxLength ?? 8000

type Offered<K extends string> = Record<string, unknown> & Record<K, string>

/** The options of a question that a card can show, as the agent wrote them. The cards and the answers both count options in THIS list. */
function offeredOptions(input: unknown): Offered<'label'>[] {
  if (!Array.isArray(input)) return []
  return input
    .filter((o): o is Offered<'label'> => isRecord(o) && typeof o.label === 'string' && o.label.trim() !== '')
    .slice(0, SDK_ASK_OPTIONS_MAX)
}

/** The questions of an AskUserQuestion input that can be asked, as the agent wrote them, each with its place in the input. */
function offeredQuestions(input: unknown): { index: number; record: Offered<'question'> }[] {
  const value = isRecord(input) && input.type === 'record' ? input.value : input
  const questions = isRecord(value) ? value.questions : undefined
  if (!Array.isArray(questions)) return []
  return questions
    .map((record: unknown, index) => ({ index, record }))
    .filter(
      (q): q is { index: number; record: Offered<'question'> } =>
        isRecord(q.record) && typeof q.record.question === 'string' && q.record.question.trim() !== '',
    )
    .slice(0, SDK_ASK_QUESTIONS_MAX)
}

/** The labels cut to the schema's length. Long ones that would look the same once cut keep their endings, so the owner can tell them apart. */
function shownLabels(labels: string[]): string[] {
  const cut = labels.map((label) => clipUnits(label, optionLabelMax))
  if (new Set(cut).size === cut.length || labels.every((label) => label.length <= optionLabelMax)) return cut
  return distinctLabels(labels, optionLabelMax - 8) // room for the number it may add
}

function userInputOptions(input: unknown): SdkQuestionT['options'] {
  const offered = offeredOptions(input)
  const labels = shownLabels(offered.map((option) => option.label.trim()))
  return offered.map((option, i) => {
    const description = typeof option.description === 'string' ? option.description.trim() : ''
    return {
      label: labels[i] as string,
      description: clipUnits(description || option.label.trim(), optionDescriptionMax),
      ...(typeof option.preview === 'string' ? { preview: clipUnits(option.preview, previewMax) } : {}),
    }
  })
}

export function userInputQuestions(input: unknown): SdkQuestionT[] {
  return offeredQuestions(input).map(({ index, record }) => {
    const raw = record.question
    const header =
      typeof record.header === 'string' && record.header.trim().length > 0
        ? record.header.trim()
        : `Question ${index + 1}`
    return {
      // the answer is keyed by the question exactly as the agent wrote it: two that differ only by spaces stay two
      id: clipUnits(raw, SdkQuestion.shape.id.maxLength ?? questionTextMax),
      header: clipUnits(header, SdkQuestion.shape.header.maxLength ?? questionTextMax),
      question: clipUnits(raw.trim(), questionTextMax),
      options: userInputOptions(record.options),
      multiSelect: record.multiSelect === true,
    }
  })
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
    const labels = question.options.map((option) => option.label)
    for (const label of distinctLabels(labels, DIALOG_SUBJECT_MAX - `${INCLUDE} ? `.length))
      cards.push({ question: `${INCLUDE} ${label}? ${question.question}`, options: [INCLUDE, SKIP] })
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
 * `choices` are the indexes of the options the owner tapped, `input` the tool input the questions came from: a tapped option is answered with
 * the agent's own label from there, never with the text a card or a message carried, which may be cut. An index that names no option is no answer.
 */
export function answersFromCard(
  cardAnswer: CardAnswers,
  questions: readonly SdkQuestionT[],
  choices: Readonly<Partial<Record<number, number>>> = {},
  input?: unknown,
): Record<string, string | string[]> {
  const asked = offeredQuestions(input)
  const answers: Array<[string, string | string[]]> = []
  let card = 0
  const read = () => {
    const answer = cardAnswer[card++]
    return answer === NO_ANSWER_YET ? undefined : answer
  }
  for (const [at, question] of questions.entries()) {
    const key = asked[at]?.record.question ?? question.id // the question exactly as asked: `id` may be cut
    const labels = offeredOptions(asked[at]?.record.options ?? question.options).map((option) => option.label)
    if (!question.multiSelect) {
      const choice = choices[card]
      const text = read()
      const answer = text === undefined || choice === undefined ? text : labels[choice]
      answers.push([key, answer ?? NO_ANSWER_YET])
      continue
    }
    const options = labels.map((label) => [label, read()] as const)
    const extra = question.allowCustomAnswer !== false ? read() : undefined
    if (
      options.some(([, answer]) => answer === undefined) ||
      (question.allowCustomAnswer !== false && extra === undefined)
    ) {
      answers.push([key, NO_ANSWER_YET])
      continue
    }
    const selected: string[] = []
    for (const [label, answer] of options) {
      if (answer === INCLUDE) selected.push(label)
      else if (answer !== SKIP && answer !== undefined) selected.push(answer)
    }
    if (extra !== undefined && extra !== NO_ADDITIONAL_ANSWER) selected.push(extra)
    answers.push([key, selected])
  }
  return Object.fromEntries(answers)
}

/** Did the owner answer any question fully? (None: the agent is told, in the pane hook's words, to carry on and ask again.) */
export const anyAnswered = (answers: Readonly<Record<string, unknown>>): boolean =>
  Object.values(answers).some((a) => a !== NO_ANSWER_YET)
