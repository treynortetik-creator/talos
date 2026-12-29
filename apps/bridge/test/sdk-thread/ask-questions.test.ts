// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { describe, expect, it, test } from 'bun:test'
import { SdkPermissionAsk, SdkQuestion } from '@talos-app/protocol'
import { NO_ANSWER_YET } from '../../src/permission/question-words.ts'
import {
  answersFromCard,
  anyAnswered,
  questionCardFromAsk,
  sdkUserInputAnswers,
  userInputQuestions,
} from '../../src/sdk-thread/ask-questions.ts'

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
  const request = { requestId: 'request-1', thread: 'general', kind: 'user_input', tool: 'AskUserQuestion' }
  const ask = SdkPermissionAsk.parse({ ...request, questions, input: {} })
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

describe('a tapped option is answered by its index, from the input the agent sent (#2130)', () => {
  const long = 'x'.repeat(2000)
  const input = {
    questions: [
      null,
      { question: `${long} one`, options: ['odd', { label: ' ' }, { label: `${long} A ` }, { label: `${long} B` }] },
      { question: `${long} two`, options: [{ label: `${long} A` }, { label: `${long} B` }], multiSelect: true },
    ],
  }
  const questions = userInputQuestions(input)
  it('gives the whole label under the whole question, and what is shown still fits the schema', () => {
    expect(SdkQuestion.array().parse(questions)).toEqual(questions)
    const texts = { 0: 'cut', 1: 'Skip', 2: 'Include', 3: 'No additional answer' }
    expect(answersFromCard(texts, questions, { 0: 0, 1: 1, 2: 0, 3: 0 }, input)).toEqual({
      [`${long} one`]: `${long} A `,
      [`${long} two`]: [`${long} B`],
    })
  })
  it('typed words are the answer as typed, and an index that names no option is no answer', () => {
    const one = questions.slice(0, 1)
    expect(answersFromCard({ 0: 'my own' }, one, {}, input)).toEqual({ [`${long} one`]: 'my own' })
    expect(answersFromCard({ 0: 'cut' }, one, { 0: 2 }, input)).toEqual({ [`${long} one`]: NO_ANSWER_YET })
    expect(answersFromCard({}, one, { 0: 0 }, input)).toEqual({ [`${long} one`]: NO_ANSWER_YET })
  })
})

describe('a question counts as answered only when every one of its cards was', () => {
  const multi = userInputQuestions({
    questions: [{ question: 'Which checks?', options: [{ label: 'Types' }, { label: 'Lint' }], multiSelect: true }],
  }) // cards: Include Types?, Include Lint?, then the extra answer
  it('a tap on "No additional answer" alone is not an answer', () => {
    const a = answersFromCard({ 0: NO_ANSWER_YET, 1: NO_ANSWER_YET, 2: 'No additional answer' }, multi)
    expect(a).toEqual({ 'Which checks?': NO_ANSWER_YET })
    expect(anyAnswered(a)).toBe(false)
  })
})
