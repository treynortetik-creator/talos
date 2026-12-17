// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
import { describe, expect, it } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ClaudeConversationNotFoundError,
  claudeHistoryEndsOnFailedRequest,
  claudeResumeSessionAt,
  transcriptHasUnseenMessages,
} from '../../src/sdk-thread/resume-at.ts'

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

  it('steps back over a steer stored only as a queued command before the abort rows', () => {
    const steer = { ...entry('steer', 'user', 'Also do this'), isQueuedCommand: true }
    const stop = entry('stop', 'user', '[Request interrupted by user]')
    assert.equal(claudeResumeSessionAt([prompt, entry('reply', 'assistant', 'Working'), steer, stop]), 'reply')
    assert.equal(claudeResumeSessionAt([prompt, steer]), undefined)
  })

  it('recognizes history that ends on a failed request', () => {
    const failed = {
      uuid: 'failed',
      type: 'assistant',
      message: { content: 'API Error: Request rejected (429)', model: '<synthetic>' },
    }
    assert.ok(claudeHistoryEndsOnFailedRequest([prompt, failed]))
    assert.equal(claudeResumeSessionAt([prompt, failed]), 'prompt')
    assert.equal(claudeResumeSessionAt([failed]), undefined)
    assert.ok(!claudeHistoryEndsOnFailedRequest([prompt, entry('stop', 'user', '[Request interrupted by user]')]))
    assert.ok(!claudeHistoryEndsOnFailedRequest([prompt, entry('reply', 'assistant', 'Done')]))
  })
})

describe('saved transcript tail', () => {
  const line = (uuid: string, content: unknown, extra = {}) =>
    `${JSON.stringify({ type: 'user', uuid, message: { content }, ...extra })}\n`
  const anchor = line('own', 'Request')
  const large =
    line('later', 'x'.repeat(1_200_000)) +
    line('reply', [{ type: 'text', text: 'y'.repeat(1_200_000) }], { type: 'assistant' })
  it.each([
    { name: 'later message', data: anchor + line('later', 'Hello'), missed: true },
    { name: 'later exchange larger than the first read', data: anchor + large, missed: true },
    { name: 'no anchor in a long transcript', data: large, missed: false },
    { name: 'latest anchor', data: anchor + line('other', 'older') + line('own-2', 'Latest'), missed: false },
    {
      name: 'bookkeeping, abort and unfinished line',
      data:
        anchor +
        line('side', 'text', { isSidechain: true }) +
        line('meta', 'text', { isMeta: true }) +
        line('summary', 'text', { isCompactSummary: true }) +
        'bad json\n' +
        line('stop', '[Request interrupted by user]') +
        line('partial', 'unfinished').trimEnd(),
      missed: false,
    },
    { name: 'missing file', data: null, missed: false },
  ])('$name', async ({ data, missed }) => {
    const dir = await mkdtemp(join(tmpdir(), 'resume-at-'))
    try {
      const path = join(dir, 'session.jsonl')
      if (data !== null) await writeFile(path, data)
      expect(await transcriptHasUnseenMessages(path, new Set(['own', 'own-2']))).toBe(missed)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

it('recognizes a missing conversation from a failed result or startup stderr', () => {
  const missing = 'No conversation found with session ID: example'
  const cause = new Error('process exited')
  const classify = (answered: boolean, stderr: string, errors: string[]) =>
    ClaudeConversationNotFoundError.from(cause, answered, stderr, errors)
  expect(classify(false, `Error: ${missing}`, [])?.cause).toBe(cause)
  expect(classify(true, '', [missing])).toBeInstanceOf(ClaudeConversationNotFoundError)
  expect(classify(true, missing, [])).toBeUndefined()
  expect(classify(false, 'Permission denied', [])).toBeUndefined()
})
