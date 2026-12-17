// MainStreamWatch's stuck rules around an API outage (#1786).
import { expect, it } from 'bun:test'
import { MAIN_RESTART } from '@talos-app/protocol'
import type { SdkMessage } from '../../src/sdk-thread/port.ts'
import { MainStreamWatch } from '../../src/supervisor/main-stream-watch.ts'

const retry = { type: 'system', subtype: 'api_retry' } as unknown as SdkMessage
const toolUse = { type: 'assistant', message: { content: [{ type: 'tool_use' }] } } as unknown as SdkMessage

it('output Main printed after the owner message still protects it after an outage clears (a quiet tool call is not stuck)', () => {
  const w = new MainStreamWatch()
  const oldest = 1_000
  w.begin(1)
  w.event(toolUse, 2, 2_000) // Main answered after the message (output at wall 2 s), then sits in a long tool call
  w.api(retry, 3_000) // Main's own connection error: only that source holds stuck back (#2022)
  expect(w.stalled(true, 3, 3_000, oldest)).toBe(false)
  w.api(toolUse, 10_000) // output ends it
  expect(w.stalled(true, 10, 10_000, oldest)).toBe(false) // the clock restarts here
  const later = 10_000 + (MAIN_RESTART.unseen_s + MAIN_RESTART.unseen_quiet_s) * 1000
  expect(w.stalled(true, later / 1000, later, oldest)).toBe(false)
})

it('a message Main never read is stuck unseen_s after the outage cleared, not from its arrival', () => {
  const w = new MainStreamWatch()
  w.begin(1)
  w.api(retry, 3_000) // Main's own connection error: only that source holds stuck back (#2022)
  w.stalled(true, 3, 3_000, 1_000)
  w.api(toolUse, 10_000) // output ends it
  w.stalled(true, 10, 10_000, 1_000)
  const at = 10_000 + MAIN_RESTART.unseen_s * 1000
  expect(w.stalled(false, at / 1000 - 1, at - 1000, 1_000)).toBe(false)
  expect(w.stalled(false, at / 1000, at, 1_000)).toBe(true)
})

const answered = { type: 'system', subtype: 'api_retry', error_status: 529 } as unknown as SdkMessage
const streamed = { type: 'stream_event', event: { delta: { type: 'text_delta' } } } as unknown as SdkMessage

it('a server status ends an outage without counting as Claude output: the connect check is not distrusted (#2022)', () => {
  const w = new MainStreamWatch()
  w.begin(1)
  expect(w.probeDown(3_000)).toBe(true) // only the connect check marked it
  expect(w.api(answered, 4_000)).toBe(true) // the server answered: the mark ends
  expect(w.apiDown).toBe(false)
  expect(w.probeWrong()).toBe(false) // a status is no proof the check was wrong, so probing stays on
  // the same for an outage Main itself reported
  w.api(retry, 5_000)
  expect(w.api(answered, 6_000)).toBe(true)
  expect(w.probeWrong()).toBe(false)
  // control: a streamed event after a check-only mark does distrust the check
  w.probeDown(7_000)
  w.api(streamed, 8_000)
  expect(w.probeWrong()).toBe(true)
})

it("a server status that ends Main's own outage gives the full stuck timer from the clear (#1786)", () => {
  const w = new MainStreamWatch()
  w.begin(1)
  w.api(retry, 3_000) // Main's own connection error
  w.stalled(true, 3, 3_000, 1_000) // held back; the outage is noted
  expect(w.api(answered, 10_000)).toBe(true) // the server answers: ends it
  w.stalled(true, 10, 10_000, 1_000) // the first look after the clear starts the clock
  const at = 10_000 + MAIN_RESTART.unseen_s * 1000
  expect(w.stalled(false, at / 1000 - 1, at - 1000, 1_000)).toBe(false)
  expect(w.stalled(false, at / 1000, at, 1_000)).toBe(true)
})
