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
