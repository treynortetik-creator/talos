// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import { describe, expect, it } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as resume from '../../src/sdk-thread/resume-at.ts'
import { claudeResumeSessionAt } from '../../src/sdk-thread/resume-at.ts'
import { compactedChat, SID } from './rig.ts'

describe('ClaudeAdapterV2 native resume history', () => {
  const entry = (uuid: string, type: string, content: unknown) => ({
    uuid,
    type,
    message: { content },
  })
  const prompt = entry('prompt', 'user', 'Run the task')
  const completed = entry('completed-tool', 'user', [
    { type: 'tool_result', tool_use_id: 'done', content: 'Saved', is_error: false },
  ])
  const call = entry('call', 'assistant', [{ type: 'tool_use', id: 'pending', name: 'Bash', input: {} }])
  const interrupted = entry('stopped-tool', 'user', [
    {
      type: 'tool_result',
      tool_use_id: 'pending',
      content: "The user doesn't want to proceed with this tool use. STOP",
      is_error: true,
    },
  ])
  it.each([
    {
      name: 'an interrupted reply',
      messages: [
        prompt,
        entry('reply', 'assistant', 'Partial response'),
        entry('stop', 'user', [{ type: 'text', text: '[Request interrupted by user]' }]),
      ],
      head: 'reply',
    },
    {
      name: 'an interrupted tool after completed work',
      messages: [
        prompt,
        completed,
        call,
        interrupted,
        entry('stop', 'user', '[Request interrupted by user for tool use]'),
      ],
      head: 'call',
    },
    {
      name: 'an interrupted request before any reply',
      messages: [prompt, entry('stop', 'user', '[Request interrupted by user]')],
      head: 'prompt',
    },
    {
      name: 'completed tool results',
      messages: [prompt, completed, entry('stop', 'user', '[Request interrupted by user]')],
      head: 'completed-tool',
    },
    { name: 'an explicit refusal', messages: [prompt, call, interrupted], head: undefined },
    {
      name: 'ordinary conversation text',
      messages: [prompt, entry('reply', 'assistant', 'Continue where you left off.')],
      head: undefined,
    },
  ])('selects the native history head for $name', ({ messages, head }) => {
    assert.equal(claudeResumeSessionAt(messages), head)
  })
})

it('a compacted chat can still be rewound to a message from before the compaction or after it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rewind-compacted-'))
  await mkdir(join(dir, 'projects', 'p'), { recursive: true })
  await writeFile(join(dir, 'projects', 'p', `${SID(1)}.jsonl`), compactedChat(SID(1)))
  const fork = (id: string) => resume.forkAtOwnerMessage(dir, SID(1), dir, 'trip', id)
  expect([typeof (await fork('before')), typeof (await fork('after'))]).toEqual(['string', 'string'])
  expect(await fork('never sent')).toBeUndefined()
  await rm(dir, { recursive: true, force: true })
})
