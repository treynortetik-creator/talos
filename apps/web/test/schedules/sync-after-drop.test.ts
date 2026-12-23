// The Schedules list after the Mac drops mid-request (features/schedules/sync.ts). A `schedules.list` in flight when the bridge
// went away is never answered, only timed out; it used to stay the shared in-flight request, so every refresh after the Mac
// came back waited on it, and its late failure then marked a fresh list as an error.
import { describe, expect, it, vi } from 'vitest'
import { abandonRefresh, refreshSchedules } from '../../src/features/schedules/sync.ts'
import { setup } from '../cards/helpers.tsx'

/** A list call that waits until the test settles it. */
function pending() {
  let settle!: (err?: Error) => void
  const p = new Promise<void>((resolve, reject) => {
    settle = (err) => (err ? reject(err) : resolve())
  })
  return { p, settle }
}

describe('refreshSchedules after the Mac drops', () => {
  it('a refresh when the Mac is back starts a new request at once, not the dead one', async () => {
    const client = setup()
    const first = pending()
    const second = pending()
    const calls = vi.fn().mockReturnValueOnce(first.p).mockReturnValueOnce(second.p)
    client.schedules.listSchedules = calls as never
    void refreshSchedules(client)
    void refreshSchedules(client) // shared while it runs
    expect(calls).toHaveBeenCalledTimes(1)
    abandonRefresh(client) // the Mac went away
    const again = refreshSchedules(client) // the Mac is back
    expect(calls).toHaveBeenCalledTimes(2)
    second.settle()
    await again
  })
})
