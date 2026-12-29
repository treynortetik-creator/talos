// #1763: baseOf hands the card the scheduler's "prompt cut" flag, so the card can say the end of the prompt is not shown.
import { expect, test } from 'bun:test'
import { baseOf } from '../../src/schedules/service-propose.ts'

const detail = (truncated: boolean) => ({
  detail: { schedule: { id: 'j' }, prompt: 'p', prompt_truncated: truncated, guard: null, next_runs: [], runs: [] },
})
const run = (truncated: boolean) => baseOf.call({ adapter: { detail: async () => detail(truncated) } } as never, 'j')

test('passes prompt_truncated through when Chronos cut the prompt', async () => {
  expect((await run(true))?.base.prompt_truncated).toBe(true)
})
