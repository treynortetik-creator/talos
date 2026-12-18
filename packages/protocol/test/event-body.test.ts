// `NormalizedEvent.body` (#2060): the whole message text, optional, for the agent only. An event without it still parses
// (an old integration or relay), an old reader that has no such field drops it without refusing the frame, and the app's
// inbox item never carries it.
import { describe, expect, it } from 'vitest'
import { BODY_MAX_CHARS, HookDigestFrame, HookEventFrame, InboxItem, NormalizedEvent } from '../src/index.ts'

const EVENT = {
  id: 'e_01JBF3WA0H1J2K3M4N5P6Q7R8S',
  source: 'slack',
  connection: 'cn_0123456789abcdefghijkl',
  kind: 'slack.dm',
  title: 'Direct message from @U0SENDER01',
  summary: '@U0SENDER01: the start…',
  actor: { id: 'U0SENDER01' },
  ts: '2030-01-01T00:00:00.000Z',
  thread: 'inbox',
  work: false,
  priority: 'high',
  dedup_key: 'slack:Ev0A',
}
const frame = (event: object) => ({
  v: 1,
  id: '01JBF3WA0H1J2K3M4N5P6Q7R8S',
  ts: '2030-01-01T00:00:00.000Z',
  type: 'hook.event',
  event,
  delivery: 'live',
})
/** The event schema as an older build had it: no `body`, and no `.strict()` (a plain z.object). */
const OLD = NormalizedEvent.omit({ body: true })

describe('NormalizedEvent.body', () => {
  it('is optional: an event without one parses and has none', () => {
    const r = NormalizedEvent.safeParse(EVENT)
    expect(r.success).toBe(true)
    expect(r.success && 'body' in r.data).toBe(false)
    expect(HookEventFrame.safeParse(frame(EVENT)).success).toBe(true)
  })
  it('takes up to the protocol limit and refuses more', () => {
    expect(NormalizedEvent.safeParse({ ...EVENT, body: 'x'.repeat(BODY_MAX_CHARS) }).success).toBe(true)
    expect(NormalizedEvent.safeParse({ ...EVENT, body: 'x'.repeat(BODY_MAX_CHARS + 1) }).success).toBe(false)
    expect(BODY_MAX_CHARS).toBeGreaterThan(4000) // room for 4,000 characters of text and the "message cut" line
  })
  it('summary keeps its 280 limit', () => {
    expect(NormalizedEvent.safeParse({ ...EVENT, summary: 'x'.repeat(281) }).success).toBe(false)
  })
  it('an old reader takes the new event and drops the body; the new reader takes an old event', () => {
    const withBody = { ...EVENT, body: 'the whole text' }
    const old = OLD.safeParse(withBody)
    expect(old.success).toBe(true)
    expect(old.success && 'body' in old.data).toBe(false)
    expect(OLD.safeParse(EVENT).success && NormalizedEvent.safeParse(EVENT).success).toBe(true)
    // the frames that carry an event are plain objects too: a body does not make them unreadable
    expect(HookEventFrame.safeParse(frame(withBody)).success).toBe(true)
    expect(
      HookDigestFrame.safeParse({
        ...frame(withBody),
        type: 'hook.digest',
        window: { start: EVENT.ts, end: EVENT.ts },
        threads: [],
        events: [withBody],
      }).success,
    ).toBe(true)
  })
  it("the app's inbox item drops it", () => {
    const r = InboxItem.safeParse({ ...EVENT, body: 'the whole text', state: 'new' })
    expect(r.success).toBe(true)
    expect(r.success && 'body' in r.data).toBe(false)
  })
})
