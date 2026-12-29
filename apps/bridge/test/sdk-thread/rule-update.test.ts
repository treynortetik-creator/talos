import { expect, test } from 'bun:test'
import { ruleUpdate } from '../../src/sdk-thread/rule-update.ts'
import { testTempDir } from '../temp-dirs.ts'

test('a resumed session gets changed rules once and older sessions get only the card rules', async () => {
  const [home, session_id] = [testTempDir('rules-'), '11111111-2222-3333-4444-555555555555']
  const start = (text: string, resume = true) => ruleUpdate(home, resume, { text, cards: 'Ask once.' })
  const event = 'UserPromptSubmit'
  const prompt = { hook_event_name: event, prompt: 'Read', session_id, cwd: '', transcript_path: '' } as const
  const submit = (hook: ReturnType<typeof start>) => hook(prompt, undefined, { signal: new AbortController().signal })
  const note = (s: string) => ({
    hookSpecificOutput: { hookEventName: event, additionalContext: `From Talos (updated rules): ${s}` } as const,
  })
  expect(await submit(start('Keep. Ask once.'))).toEqual(note('Ask once.'))
  expect(await submit(start('Keep. Old.', false))).toEqual({})
  const resumed = start('Keep. Changed. Added.')
  expect(await submit(resumed)).toEqual(note('Changed. Added.'))
  expect(await submit(resumed)).toEqual({})
  expect(await submit(start('Keep. Changed. Added.'))).toEqual({})
})
