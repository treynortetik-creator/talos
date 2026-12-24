// Regression tests for the Claude Code session controls in the web app; each test names the bug it guards.
import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createSessionController } from '../../src/features/session/store.ts'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

describe('R4: a result that lands after the phone gave up still shows', () => {
  // Phone 20 s < bridge 45 s backstop < a real compaction. A compact that finishes at 30 s says "The Mac did not answer"
  // forever, and the real "Compacted." is dropped by settle().
  it('a late ok result replaces "The Mac did not answer"', async () => {
    const client = setup()
    const ctl = createSessionController(client, { timeoutMs: 40 })
    ctl.start()
    await wait()
    client.session.mute(true)
    const o = await ctl.compact('general')
    expect(o).toMatchObject({ kind: 'error', text: 'The Mac did not answer' })
    const sent = client.sent.filter((f) => f.type === 'session.control').at(-1) as { control_id: string }
    client.emit('session.control.result', {
      control_id: sent.control_id,
      ok: true,
      text: 'Compacted.',
      at: new Date().toISOString(),
    })
    await wait()
    expect(ctl.store.getState().last).toMatchObject({ kind: 'ok', text: 'Compacted.' })
  })
})
