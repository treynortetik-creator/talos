// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts @ a22a4f9bba
import { describe, expect, it, test } from 'bun:test'
import { SdkQuestion } from '@talos-app/protocol'
import { NO_ANSWER_YET } from '../../src/permission/question-words.ts'
import { answersFromCard, anyAnswered, userInputQuestions } from '../../src/sdk-thread/ask-questions.ts'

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
