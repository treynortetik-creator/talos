import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { newId } from '@talos-app/protocol'
import { firstRequestText } from '../../src/main-wake.ts'
import { REPLY_TOOL } from '../../src/sdk-thread/live-reply.ts'
import { claudeInput } from '../../src/sdk-thread/next-message.ts'
import { testTempDir } from '../temp-dirs.ts'

test('a suggestion follows the reply in its own turn and thread', () => {
  const home = testTempDir('suggest-')
  writeFileSync(`${home}/config.json`, JSON.stringify({ prompt_suggestions: true }))
  const { nextMessage: next } = claudeInput(home, { resume: 's' }, () => null)
  if (!next) throw new Error('Missing suggestion reader')
  const offer = { type: 'prompt_suggestion', session_id: 's', suggestion: 'Show me more' }
  const turn = (thread_id: string, tool: string) => {
    const key = newId('m')
    const messages = [{ meta: { trust: 'owner', kind: 'text', thread_id }, content: 'List files' }]
    next.start(thread_id, firstRequestText(JSON.stringify({ messages, note: 'Confirm' })))
    const call = (name: string, content: string) => {
      const block = { type: 'tool_use', id: name, name, input: { thread_id } }
      next.read({ type: 'assistant', message: { content: [block] } })
      next.read({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: name, content }] } })
    }
    call(tool, 'one')
    call(REPLY_TOOL, `sent (id: ${key})`)
    const result = { type: 'result', subtype: 'success', session_id: 's', user_message_uuid: thread_id }
    next.read(result)
    return { key, received: next.read(offer) }
  }
  expect(turn('general', 'WebFetch').received).toBeUndefined()
  const { key, received } = turn('work', 'Read')
  expect(received).toEqual({ thread: 'work', key, suggestion: offer.suggestion })
  expect(next.read(offer)).toBeUndefined()
})
