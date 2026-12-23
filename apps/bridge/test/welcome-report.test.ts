// Exercise the signed read across the relay and the real bridge with the harness's computer.
import { expect, test } from 'bun:test'
import { newUlid, ReadinessReport } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { startHarness } from './helpers.ts'

test('the paired device receives the local readiness measurements', async () => {
  const previous = process.env.CLAUDE_AGENT_SDK_VERSION
  const h = await startHarness()
  try {
    const id = newUlid()
    h.app.send(await h.app.sign({ ...mkFrame('readiness.request'), request_id: id }))
    const f = await h.app.expectFrame('readiness.response', (x) => x.request_id === id, {
      answerTo: id,
      direction: 'in',
    })
    expect(ReadinessReport.parse(f.report)).toEqual(f.report)
  } finally {
    await h.stop()
    if (previous === undefined) delete process.env.CLAUDE_AGENT_SDK_VERSION
    else process.env.CLAUDE_AGENT_SDK_VERSION = previous
  }
})
