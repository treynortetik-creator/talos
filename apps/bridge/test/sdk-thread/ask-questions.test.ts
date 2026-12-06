// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { describe, expect, it, test } from 'bun:test'
import { SDK_ASK_OPTIONS_MAX, SDK_ASK_QUESTIONS_MAX, SdkPermissionAsk, SdkQuestion } from '@talos-app/protocol'
import { NO_ANSWER_YET } from '../../src/permission/question-words.ts'
import {
  answersFromCard,
  anyAnswered,
  questionCardFromAsk,
  sdkUserInputAnswers,
  userInputQuestions,
} from '../../src/sdk-thread/ask-questions.ts'

test('projects AskUserQuestion input with question text as the answer key', () => {
  const preview = '\n  **Proposed change**\n\n```ts\n\tconst enabled = true;\n```\n  '
  const question = {
    header: 'Approach',
    question: 'Which approach?',
    options: [
      { label: 'Simple', description: 'Use fewer moving parts', preview },
      { label: 'Safe', description: 'Keep the current setup' },
    ],
    multiSelect: true,
  }
  expect(userInputQuestions({ questions: [question] })).toEqual([{ ...question, id: 'Which approach?' }])
  expect(userInputQuestions({ type: 'record', value: { questions: [question] } })).toEqual([
    { ...question, id: 'Which approach?' },
  ])
  expect(
    sdkUserInputAnswers({ 'Which approach?': ['Simple', 8, 'Safe'], 'Proceed now?': 'Yes', unused: false }),
  ).toEqual({
    'Which approach?': 'Simple, Safe',
    'Proceed now?': 'Yes',
  })
})

test('bounds hostile input to the protocol schema without splitting surrogate pairs', () => {
  const longText = `${'x'.repeat(1999)}😀${'x'.repeat(7000)}`
  const preview = `${'y'.repeat(7999)}😀extra`
  const questions = userInputQuestions({
    questions: [
      null,
      false,
      { question: ' ' },
      ...Array.from({ length: 100 }, () => ({
        header: longText,
        question: longText,
        options: [null, 'bad', { label: ' ' }, ...Array.from({ length: 100 }, () => ({ label: longText, preview }))],
      })),
    ],
  })
  expect(questions).toHaveLength(SDK_ASK_QUESTIONS_MAX)
  expect(questions[0]?.options).toHaveLength(SDK_ASK_OPTIONS_MAX)
  expect(SdkQuestion.array().parse(questions)).toEqual(questions)
  expect(questions[0]?.id).toBe('x'.repeat(1999))
  expect(questions[0]?.options[0]?.preview).toBe('y'.repeat(7999))
})

test('keeps option labels and free text through the question cards', () => {
  const questions = userInputQuestions({
    questions: [
      { question: 'Which approach?', options: [{ label: 'Simple', preview: 'Not shown' }, { label: 'Safe' }] },
      {
        question: 'Which checks?',
        options: [{ label: 'Formatting' }, { label: 'Types' }, { label: 'Lint' }],
        multiSelect: true,
      },
      { question: 'Any other concern?', options: [{ label: 'None' }, { label: 'Later' }] },
    ],
  })
  const ask = SdkPermissionAsk.parse({
    requestId: 'request-1',
    thread: 'general',
    kind: 'user_input',
    tool: 'AskUserQuestion',
    questions,
    input: {},
  })
  const cards = questionCardFromAsk(ask)
  expect(cards[0]).toEqual({ question: 'Which approach?', options: ['Simple', 'Safe'] })
  expect(cards.slice(1, 4).map((card) => card.options)).toEqual(Array.from({ length: 3 }, () => ['Include', 'Skip']))
  expect(cards[4]?.options).toEqual(['No additional answer'])
  expect(cards[5]?.question).toBe('Any other concern?')
  const answers = answersFromCard(
    { 0: 'Safe', 1: 'Include', 2: 'Include', 3: 'Skip', 4: 'Accessibility', 5: 'Use a narrow screen' },
    questions,
  )
  expect(answers).toEqual({
    'Which approach?': 'Safe',
    'Which checks?': ['Formatting', 'Types', 'Accessibility'],
    'Any other concern?': 'Use a narrow screen',
  })
  expect(sdkUserInputAnswers(answers)).toEqual({
    'Which approach?': 'Safe',
    'Which checks?': 'Formatting, Types, Accessibility',
    'Any other concern?': 'Use a narrow screen',
  })
})

test('does not forward a card timeout as the owner’s answer: the question is NO_ANSWER_YET, and no question answered is none answered', () => {
  const questions = userInputQuestions({
    questions: [{ question: 'Which route?' }, { question: 'Which extras?', multiSelect: true }],
  })
  const answers = answersFromCard({ 0: NO_ANSWER_YET, 1: NO_ANSWER_YET }, questions)
  expect(answers).toEqual({ 'Which route?': NO_ANSWER_YET, 'Which extras?': NO_ANSWER_YET })
  expect(anyAnswered(answers)).toBe(false)
})

describe('a question counts as answered only when every one of its cards was', () => {
  const multi = userInputQuestions({
    questions: [{ question: 'Which checks?', options: [{ label: 'Types' }, { label: 'Lint' }], multiSelect: true }],
  }) // cards: Include Types?, Include Lint?, then the extra answer
  it('a partial multi-select after the ten-minute unblock is NO_ANSWER_YET, never a selection from the cards that were tapped', () => {
    expect(answersFromCard({ 0: 'Include', 1: NO_ANSWER_YET, 2: NO_ANSWER_YET }, multi)).toEqual({
      'Which checks?': NO_ANSWER_YET,
    })
    expect(answersFromCard({ 0: 'Include', 1: 'Skip', 2: NO_ANSWER_YET }, multi)).toEqual({
      'Which checks?': NO_ANSWER_YET,
    })
  })
  it('a tap on "No additional answer" alone is not an answer', () => {
    const a = answersFromCard({ 0: NO_ANSWER_YET, 1: NO_ANSWER_YET, 2: 'No additional answer' }, multi)
    expect(a).toEqual({ 'Which checks?': NO_ANSWER_YET })
    expect(anyAnswered(a)).toBe(false)
  })
  it('every card tapped is the selection, with the extra words', () => {
    expect(answersFromCard({ 0: 'Include', 1: 'Skip', 2: 'Docs too' }, multi)).toEqual({
      'Which checks?': ['Types', 'Docs too'],
    })
  })
  it('a single-select with one of two questions answered keeps that answer and sends NO_ANSWER_YET for the other', () => {
    const two = userInputQuestions({ questions: [{ question: 'Colour?' }, { question: 'Size?' }] })
    const a = answersFromCard({ 0: 'Red' }, two)
    expect(a).toEqual({ 'Colour?': 'Red', 'Size?': NO_ANSWER_YET })
    expect(anyAnswered(a)).toBe(true)
  })
})
