// Main on the SDK reads a new message while a long command runs (issue 1660, src/supervisor/main-steer-move.ts): three seconds after a
// root command started, with a pointer waiting, the class asks the CLI to move that one command to the background. A stub child that
// records `backgroundTasks(id)` and a clock moved by hand; the host's own wiring is tried in main-sdk.test.ts.
import { expect, it } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import type { SdkMessage, SdkQuery } from '../../src/sdk-thread/port.ts'
import { MainSteerMove } from '../../src/supervisor/main-steer-move.ts'

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const call = (
  id: string,
  name = 'Bash',
  input: Record<string, unknown> = {},
  parent: string | null = null,
): SdkMessage => ({
  type: 'assistant',
  parent_tool_use_id: parent,
  message: { content: [{ type: 'tool_use', id, name, input }] },
})

function rig(answers: boolean[] = [true]) {
  const clock = fakeClock()
  const asked: Array<string | undefined> = []
  const audits: string[] = []
  const state: { pointer: string | undefined; cards: string[] } = { pointer: 'p-1', cards: [] }
  const child = {
    backgroundTasks: async (id?: string) => {
      asked.push(id)
      return answers[Math.min(asked.length - 1, answers.length - 1)] ?? false
    },
  } as unknown as SdkQuery
  const move = new MainSteerMove({
    clock,
    audit: (e) => audits.push(e),
    pointer: () => state.pointer,
    taken: () => {
      state.pointer = undefined
      audits.push('taken')
    },
    cardOpen: (id) => state.cards.includes(id),
    live: () => true,
  })
  const wait = async (ms: number) => {
    clock.advance(ms)
    await flush()
  }
  return { clock, asked, audits, state, child, move, wait }
}

it('moves a command 3 s after it started, by its id, with the pointer waiting', async () => {
  const r = rig()
  r.move.message(call('t1'), r.child)
  r.move.queued() // the pointer is queued after the command began
  await r.wait(2_900)
  expect(r.asked).toEqual([])
  await r.wait(100)
  expect(r.asked).toEqual(['t1'])
  expect(r.audits).toEqual(['main_steer_moved'])
})

it('waits while the command’s own approval card is open, and starts its 3 s when the card is gone', async () => {
  const r = rig()
  r.state.cards = ['t1']
  r.move.message(call('t1'), r.child)
  r.move.queued()
  await r.wait(8_000)
  expect(r.asked).toEqual([])
  r.state.cards = []
  await r.wait(1_000) // seen gone: its grace begins
  await r.wait(2_900)
  expect(r.asked).toEqual([])
  await r.wait(100)
  expect(r.asked).toEqual(['t1'])
})
