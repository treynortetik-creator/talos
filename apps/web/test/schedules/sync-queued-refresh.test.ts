// A refresh asked for while a `schedules.list` is in flight (#1593). The list in flight may have been read on the Mac before the
// change that prompted the new ask, so it cannot answer it: one more list is taken after it, however many asked.
import { describe, expect, it, vi } from 'vitest'
import { abandonRefresh, refreshSchedules } from '../../src/features/schedules/sync.ts'
import { TalosClientError } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

/** A list call that waits until the test settles it. */
function pending() {
  let settle!: (err?: Error) => void
  const p = new Promise<void>((resolve, reject) => {
    settle = (err) => (err ? reject(err) : resolve())
  })
  return { p, settle }
}

/** Lets every queued continuation run. */
const tick = () => new Promise((r) => setTimeout(r, 0))

function two() {
  const client = setup()
  const first = pending()
  const second = pending()
  const calls = vi.fn().mockReturnValueOnce(first.p).mockReturnValueOnce(second.p)
  client.schedules.listSchedules = calls as never
  return { client, first, second, calls }
}

describe('refreshSchedules while a list is in flight', () => {
  it('takes one more list after it, and the ask is done only when that one has answered', async () => {
    const { client, first, second, calls } = two()
    void refreshSchedules(client)
    let done = false
    const b = refreshSchedules(client).then(() => {
      done = true
    })
    expect(calls).toHaveBeenCalledTimes(1) // not alongside the first
    first.settle()
    await tick()
    expect(calls).toHaveBeenCalledTimes(2)
    expect(done).toBe(false)
    second.settle()
    await b
    expect(done).toBe(true)
  })

  it('queues at most one, however many ask, and an ask during that one queues the next', async () => {
    const { client, first, second, calls } = two()
    const all = [refreshSchedules(client), refreshSchedules(client), refreshSchedules(client)]
    first.settle()
    await tick()
    expect(calls).toHaveBeenCalledTimes(2)
    calls.mockResolvedValue(undefined)
    const late = refreshSchedules(client)
    second.settle()
    await Promise.all([...all, late])
    expect(calls).toHaveBeenCalledTimes(3)
  })

  it('still takes it when the first one fails', async () => {
    const { client, first, second, calls } = two()
    void refreshSchedules(client)
    const b = refreshSchedules(client)
    first.settle(new TalosClientError('internal', 'no_answer'))
    await tick()
    expect(calls).toHaveBeenCalledTimes(2)
    second.settle()
    await b
  })

  it('drops the queued one when the Mac goes away', async () => {
    const { client, first, calls } = two()
    void refreshSchedules(client)
    const b = refreshSchedules(client)
    abandonRefresh(client)
    first.settle(new TalosClientError('internal', 'abandoned'))
    await b
    expect(calls).toHaveBeenCalledTimes(1)
  })
})
