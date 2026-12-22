import { expect, it } from 'bun:test'
import { API_DOWN_NOTICE_S, MainStreamWatch } from '../src/supervisor/main-stream-watch.ts'

it('a retry with an HTTP status (the server answered) ends the "cannot reach Claude" state', () => {
  const w = new MainStreamWatch()
  w.api({ type: 'system', subtype: 'api_retry', attempt: 1, error_status: null } as never, 0)
  expect(w.api({ type: 'system', subtype: 'api_retry', attempt: 2, error_status: 529 } as never, 5_000)).toBe(true)
  expect(w.apiDown).toBe(false)
  expect(w.apiNoticeDue((API_DOWN_NOTICE_S + 5) * 1000)).toBe(false)
})

it('a status retry ends an outage the connect check marked, and a later no-status retry starts a fresh one the SDK owns', () => {
  const w = new MainStreamWatch()
  expect(w.probeDown(0)).toBe(true)
  expect(w.api({ type: 'system', subtype: 'api_retry', attempt: 1, error_status: 500 } as never, 5_000)).toBe(true)
  expect(w.apiDown).toBe(false)
  expect(w.api({ type: 'system', subtype: 'api_retry', attempt: 2, error_status: null } as never, 6_000)).toBe(true)
  expect(w.probeUp(7_000)).toBe(false) // the SDK's mark: only Claude's own output takes it back
  expect(w.apiDown).toBe(true)
})

const lost = { type: 'system', subtype: 'api_retry', attempt: 1, error_status: null } as never
const busy = { type: 'system', subtype: 'api_retry', attempt: 2, error_status: 529 } as never
const said = { type: 'assistant', message: { content: [{ type: 'text', text: 'Back' }] } } as never
/** Runs a link that is lost for 20 s, answers with a 529 for 5 s, and so on; returns the seconds at which the owner is told. */
const flap = (w: MainStreamWatch, from: number, to: number) => {
  const told: number[] = []
  for (let s = from; s < to; s++) {
    if ((s - from) % 25 === 0) w.api(lost, s * 1000)
    if ((s - from) % 25 === 20) w.api(busy, s * 1000)
    if (w.apiNoticeDue(s * 1000)) told.push(s)
  }
  return told
}

it('a link that flips between lost and a server error tells the owner once, after 60 s of lost time (#2046)', () => {
  // lost 0-20, 25-45, 50-70: the 60th lost second is second 70, when the server answers, so it is said at the next loss
  expect(flap(new MainStreamWatch(), 0, 600)).toEqual([75])
})

it('a long outage told once is not told again after a server error in between (#2046)', () => {
  const w = new MainStreamWatch()
  w.api(lost, 0)
  expect(w.apiNoticeDue(60_000)).toBe(true)
  w.api(busy, 61_000)
  w.api(lost, 62_000)
  expect(w.apiDown).toBe(true)
  expect(w.apiNoticeDue(200_000)).toBe(false)
})

it('a server that keeps answering with an error is not counted as lost time (#2046)', () => {
  const w = new MainStreamWatch()
  w.api(lost, 0)
  w.api(busy, 5_000)
  w.api(lost, 300_000) // one more dropped connection, five minutes of 529s later
  expect(w.apiNoticeDue(300_000)).toBe(false)
  expect(w.apiNoticeDue(354_000)).toBe(false)
  expect(w.apiNoticeDue(355_000)).toBe(true)
})

it('output from Claude ends the count, also while the last word was a server error: the next outage is told on its own (#2046)', () => {
  const w = new MainStreamWatch()
  w.api(lost, 0)
  expect(w.apiNoticeDue(60_000)).toBe(true)
  w.api(busy, 61_000) // not marked now
  expect(w.api(said, 62_000)).toBe(false) // nothing to publish, but the outage is over
  w.api(lost, 100_000)
  expect(w.apiNoticeDue(159_000)).toBe(false)
  expect(w.apiNoticeDue(160_000)).toBe(true)
})

const probing =
  (w: MainStreamWatch, connect: () => Promise<boolean>) =>
  (s: number, outstanding = true) =>
    w.reachCheck(
      connect,
      { outstanding, now: s, env: () => ({}) },
      () => true,
      () => s * 1000,
    )

it('a connect that works after the owner was told does not lead to a second notice in the same silence (#2046)', async () => {
  const w = new MainStreamWatch()
  let ok = false
  const check = probing(w, async () => ok)
  w.begin(0)
  await check(8)
  await check(11)
  expect(w.apiDown).toBe(true)
  expect(w.apiNoticeDue(71_000)).toBe(true)
  ok = true
  expect(await check(80)).toBe(true) // the connect check takes its mark back
  w.api(lost, 90_000) // the SDK still cannot get through
  expect(w.apiNoticeDue(300_000)).toBe(false)
})

it('a server error drops the failed connects from before it: it takes two new ones to mark again (#2046)', async () => {
  const w = new MainStreamWatch()
  let connects = 0
  const check = probing(w, async () => {
    connects++
    return false
  })
  w.begin(0)
  await check(8)
  expect(await check(11)).toBe(true)
  expect(w.api(busy, 12_000)).toBe(true)
  expect(await check(21)).toBe(false) // the first failure since the server answered
  expect(w.apiDown).toBe(false)
  expect(await check(24)).toBe(true)
  expect(connects).toBe(4)
})

it('a connect still open when the server answers does not mark it unreachable afterwards (#2046)', async () => {
  const w = new MainStreamWatch()
  const open: Array<(ok: boolean) => void> = []
  const check = probing(w, () => new Promise((r) => open.push(r)))
  w.begin(0)
  const first = check(8)
  open[0]?.(false)
  await first
  const second = check(11)
  w.api(busy, 12_000) // no mark yet, and the server just answered
  open[1]?.(false)
  expect(await second).toBe(false)
  expect(w.apiDown).toBe(false)
})

const frame = (type: string, more: object = {}, parent: string | null = 'toolu_sub') =>
  ({ type, parent_tool_use_id: parent, ...more }) as never
const toolResult = {
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
}
const failed = { error: 'unknown', message: { content: [{ type: 'text', text: 'API Error' }] } }
const notice = { message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }
// what comes from this computer, or says a request gave up: none of it is Claude answering
const notAnswers: Array<[name: string, msg: never, markStays: boolean, background?: boolean]> = [
  ["a subagent's tool result", frame('user', toolResult), true],
  ["Main's own tool result", frame('user', toolResult, null), true],
  ['an echoed owner message', frame('user', { isReplay: true, message: { role: 'user', content: 'hi' } }, null), true],
  ["a subagent's tool progress", frame('tool_progress'), true],
  ["Main's tool progress", frame('tool_progress', {}, null), true],
  ["a subagent's error message", frame('assistant', failed), false],
  ["Main's error message", frame('assistant', failed, null), false],
  ["the CLI's own notice", frame('assistant', notice, null), false],
  ["a background task's result", frame('result', { is_error: true }, null), false, true],
]
for (const [name, msg, markStays, background] of notAnswers) {
  it(`${name} in an outage does not end it: the owner is told once (#2046)`, () => {
    const w = new MainStreamWatch()
    const told: number[] = []
    for (let s = 0; s < 600; s++) {
      if (s % 100 === 0) w.api(lost, s * 1000)
      if (s % 100 === 90) {
        expect(w.api(msg, s * 1000, background)).toBe(!markStays)
        expect(w.apiDown).toBe(markStays)
      }
      if (w.apiNoticeDue(s * 1000)) told.push(s)
    }
    expect(told).toEqual([60])
  })

  it(`${name} before the 60 s are up does not start the count again (#2046)`, () => {
    const w = new MainStreamWatch()
    w.api(lost, 0)
    w.api(msg, 40_000, background)
    w.api(lost, 40_000)
    expect(w.apiNoticeDue(59_000)).toBe(false)
    expect(w.apiNoticeDue(60_000)).toBe(true)
  })

  it(`${name} takes back a mark only the connect check made, and does not call the check wrong (#2046)`, () => {
    const w = new MainStreamWatch()
    w.probeDown(0)
    expect(w.api(msg, 5_000, background)).toBe(true)
    expect(w.apiDown).toBe(false)
    expect(w.probeWrong()).toBe(false)
  })
}

for (const [name, msg] of [
  ["Main's answer", said],
  ["a subagent's answer", frame('assistant', { message: { content: [{ type: 'text', text: 'x' }] } })],
  ['an answer whose error field is empty', frame('assistant', { error: undefined, message: { content: [] } }, null)],
  ['a streamed event', frame('stream_event', { event: { type: 'message_start' } }, null)],
  ["a subagent's streamed event", frame('stream_event', { event: { type: 'message_start' } })],
  ["the turn's own result", frame('result', {}, null)],
] as Array<[string, never]>) {
  it(`${name} ends an outage: the next one is told on its own (#2046)`, () => {
    const w = new MainStreamWatch()
    w.api(lost, 0)
    expect(w.apiNoticeDue(60_000)).toBe(true)
    expect(w.api(msg, 61_000)).toBe(true)
    expect(w.apiDown).toBe(false)
    w.api(lost, 100_000)
    expect(w.apiNoticeDue(159_000)).toBe(false)
    expect(w.apiNoticeDue(160_000)).toBe(true)
  })
}
