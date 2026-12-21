// gate-reads: packages/protocol/fixtures/frames/*
// How a turn ended, in a push (owner roadmap #2): the outcome on a reply changes the fixed text's verb ("Done in General") and
// the start of the sealed body ("Done: {first line}"). No outcome, or one this build does not know: today's words, unchanged.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  asReplyOutcome,
  buildApnsBody,
  buildPushPayload,
  firstLine,
  isNeedsYouPush,
  OUTCOME_LINE_MAX,
  outcomeBody,
  type PushConfig,
  REPLY_OUTCOMES,
  ReplyFrame,
  redact,
} from '../src/index.ts'

const CFG: PushConfig = {
  agent: { name: 'Talos' },
  notifications: { show_thread_names: 'fixed_only' },
  threads: [
    { id: 'general', name: 'General', kind: 'fixed' },
    { id: 'launch_notes', name: 'Launch notes', kind: 'agent' },
  ],
}
const FIXTURE = JSON.parse(readFileSync(new URL('../fixtures/frames/reply.outcome.json', import.meta.url), 'utf8'))

describe('the fixed text of a turn-end reply', () => {
  it('each outcome has its own verb, and the thread-name rule is today’s', () => {
    const body = (outcome: string | undefined, thread = 'general') =>
      buildPushPayload({ template: 'reply', thread_id: thread, ...(outcome ? { outcome } : {}) } as never, CFG)
        .notification.body
    expect(body('done')).toBe('Done in General')
    expect(body('needs_you')).toBe('Needs you in General')
    expect(body('failed')).toBe('Failed in General')
    expect(body('done', 'launch_notes')).toBe('Done in a thread')
  })

  it('no outcome, or one this build does not know: exactly "New reply in {thread}"', () => {
    expect(buildPushPayload({ template: 'reply', thread_id: 'general' }, CFG).notification.body).toBe(
      'New reply in General',
    )
    expect(
      buildPushPayload({ template: 'reply', thread_id: 'general', outcome: 'later' as never }, CFG).notification.body,
    ).toBe('New reply in General')
    expect(asReplyOutcome('constructor')).toBeUndefined()
    expect(REPLY_OUTCOMES.map(asReplyOutcome)).toEqual([...REPLY_OUTCOMES])
  })

  it('an outcome on any other template changes nothing, and a needs-you reply is still a reply (no card category)', () => {
    const card = { template: 'needs_you', thread_id: 'general', card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6' } as const
    expect(buildPushPayload({ ...card, outcome: 'failed' }, CFG)).toEqual(buildPushPayload(card, CFG))
    const p = buildPushPayload({ template: 'reply', thread_id: 'general', outcome: 'needs_you' }, CFG)
    expect(p.talos.kind).toBe('reply')
    expect(buildApnsBody(p).aps.category).toBe('TALOS_OPEN')
  })

  it('the phone payload never carries the outcome field itself (an older phone has nothing new to read)', () => {
    const p = buildPushPayload({ template: 'reply', thread_id: 'general', outcome: 'done' }, CFG)
    expect(JSON.stringify(buildApnsBody(p))).not.toContain('outcome')
    expect(JSON.stringify(p)).not.toContain('outcome')
  })
})

describe('the sealed body of a turn-end reply', () => {
  it('the word, then the first non-empty line, whitespace collapsed', () => {
    expect(outcomeBody('done', '\n\n  The draft   is\tready.  \nSecond line')).toBe('Done: The draft is ready.')
    expect(outcomeBody('needs_you', 'Which one?')).toBe('Needs you: Which one?')
    expect(outcomeBody('failed', '   \n')).toBe('Failed')
  })

  it('at most 120 characters, with an ellipsis when cut', () => {
    const long = `${'the plan '.repeat(30)}\nnext`
    const line = firstLine(long)
    expect(line).toHaveLength(OUTCOME_LINE_MAX)
    expect(line.endsWith('…')).toBe(true)
    expect(line.startsWith('the plan the plan')).toBe(true)
    const exact = 'word '.repeat(24).trim().padEnd(OUTCOME_LINE_MAX, '.')
    expect(firstLine(exact)).toBe(exact)
  })

  it('a key in the first line is redacted, by the shared redactor', () => {
    const body = outcomeBody('done', 'use sk' + '-ant-api03-EXAMPLEEXAMPLE for the run')
    expect(body).not.toContain('EXAMPLEEXAMPLE')
    expect(body).toContain('[redacted]')
    expect(redact('sk' + '-ant-api03-EXAMPLEEXAMPLE')).toBe('[redacted]')
  })
})

describe('ReplyFrame.outcome on the wire', () => {
  it('the fixture parses, with its outcome', () => {
    const r = ReplyFrame.safeParse(FIXTURE)
    expect(r.success).toBe(true)
    expect(r.data?.outcome).toBe('done')
  })

  it('an older relay (the schema without the field) still takes the frame and drops the field', () => {
    const old = ReplyFrame.omit({ outcome: true })
    const r = old.safeParse(FIXTURE)
    expect(r.success).toBe(true)
    expect(r.data).not.toHaveProperty('outcome')
  })

  it('a word this build does not know never refuses the reply', () => {
    expect(ReplyFrame.safeParse({ ...FIXTURE, outcome: 'paused' }).success).toBe(true)
  })
})

describe('R1-1 an outcome this build cannot read never loses the reply', () => {
  for (const [name, v] of [
    ['a 33-character word', 'x'.repeat(33)],
    ['a number', 7],
    ['an object', { word: 'done' }],
    ['null', null],
  ] as const) {
    it(`${name}: the frame is taken, and the push has today’s words`, () => {
      expect(ReplyFrame.safeParse({ ...FIXTURE, outcome: v }).success).toBe(true)
      expect(asReplyOutcome(v)).toBeUndefined()
      expect(
        buildPushPayload({ template: 'reply', thread_id: 'general', outcome: v as never }, CFG).notification.body,
      ).toBe('New reply in General')
    })
  }
})

describe('R1-3 a reply that waits on the owner is a needs-you push', () => {
  it('only outcome needs_you on a reply counts; done and failed, and the outcome on another template, do not', () => {
    expect(isNeedsYouPush({ template: 'reply', outcome: 'needs_you' })).toBe(true)
    expect(isNeedsYouPush({ template: 'reply', outcome: 'done' })).toBe(false)
    expect(isNeedsYouPush({ template: 'reply', outcome: 'failed' })).toBe(false)
    expect(isNeedsYouPush({ template: 'reply' })).toBe(false)
    expect(isNeedsYouPush({ template: 'settings_changed', outcome: 'needs_you' })).toBe(false)
    expect(isNeedsYouPush({ template: 'needs_you' })).toBe(true)
  })
})

describe('R1-2 where an sk-ant- key starts and ends', () => {
  it.each([
    ['seven characters after the prefix stay', 'try sk-ant-abcdefg now', 'try sk-ant-abcdefg now'],
    ['eight are redacted', 'try sk-ant-abcdefgh now', 'try [redacted] now'],
    ['inside a word it stays', 'see task-ant-xxxxxxxx here', 'see task-ant-xxxxxxxx here'],
    ['after an underscore it is redacted', 'KEY_sk' + '-ant-api03-EXAMPLE', 'KEY_[redacted]'],
    ['as a path segment it is redacted', '/keys/sk' + '-ant-api03-EXAMPLE/file', '/keys/[redacted]/file'],
  ])('%s', (_name, input, out) => {
    expect(redact(input)).toBe(out)
  })
})
