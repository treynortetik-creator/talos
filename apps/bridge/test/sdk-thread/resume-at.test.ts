// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeResumeSessionAt, forkAtOwnerMessage } from '../../src/sdk-thread/resume-at.ts'
import { compactedChat, SID } from './rig.ts'

describe('ClaudeAdapterV2 native resume history', () => {
  const entry = (uuid: string, type: string, content: unknown) => ({ uuid, type, message: { content } })
  const prompt = entry('prompt', 'user', 'Run the task')
  const result = (tool_use_id: string, content: string, is_error: boolean) => [
    { type: 'tool_result', tool_use_id, content, is_error },
  ]
  const completed = entry('completed-tool', 'user', result('done', 'Saved', false))
  const call = entry('call', 'assistant', [{ type: 'tool_use', id: 'pending', name: 'Bash', input: {} }])
  const refusal = "The user doesn't want to proceed with this tool use. STOP"
  const interrupted = entry('stopped-tool', 'user', result('pending', refusal, true))
  const stop = entry('stop', 'user', '[Request interrupted by user]')
  const toolStop = entry('stop', 'user', '[Request interrupted by user for tool use]')
  const textStop = entry('stop', 'user', [{ type: 'text', text: stop.message.content }])
  const reply = (text: string) => entry('reply', 'assistant', text)
  it.each([
    ['an interrupted reply', [prompt, reply('Partial response'), textStop], 'reply'],
    ['an interrupted tool after completed work', [prompt, completed, call, interrupted, toolStop], 'call'],
    ['an interrupted request before any reply', [prompt, stop], 'prompt'],
    ['completed tool results', [prompt, completed, stop], 'completed-tool'],
    ['an explicit refusal', [prompt, call, interrupted], undefined],
    ['ordinary conversation text', [prompt, reply('Continue where you left off.')], undefined],
  ] as const)('selects the native history head for %s', (_, messages, head) => {
    expect(claudeResumeSessionAt(messages)).toBe(head)
  })
})

it('a compacted chat can still be rewound to a message from before the compaction or after it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rewind-compacted-'))
  await mkdir(join(dir, 'projects', 'p'), { recursive: true })
  await writeFile(join(dir, 'projects', 'p', `${SID(1)}.jsonl`), compactedChat(SID(1)))
  const fork = (id: string) => forkAtOwnerMessage(dir, SID(1), dir, 'trip', id)
  expect([typeof (await fork('before')), typeof (await fork('after'))]).toEqual(['string', 'string'])
  expect(await fork('never sent')).toBeUndefined()
  await rm(dir, { recursive: true, force: true })
})
