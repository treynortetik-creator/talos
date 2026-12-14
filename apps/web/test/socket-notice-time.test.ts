// @vitest-environment node
// A dropped-frame notice made from an `error` frame carries that frame's own time (issue 1530).
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connectedRig, type Rig } from './helpers/socket-frames.ts'

let rig: Rig
beforeEach(async () => {
  rig = await connectedRig()
})
afterEach(async () => {
  await rig.stop()
})
const notices = () => Object.values(rig.client.store.getState().messages).flat()

describe('security notice time', () => {
  it('an error frame from earlier makes a notice stamped with the frame time, not the receive time', async () => {
    const ts = new Date(Date.now() - 4 * 3600_000).toISOString()
    rig.relay.sendToApps({ ...mkFrame('error', { code: 'sig_invalid', message: 'bad' }), ts })
    await waitFor(() => notices().length === 1, 2000, 'notice')
    expect(notices()[0]?.created_at).toBe(ts)
  })

  it('a frame time in the future is not believed: the notice gets the receive time', async () => {
    const ts = new Date(Date.now() + 3600_000).toISOString()
    rig.relay.sendToApps({ ...mkFrame('error', { code: 'sig_invalid', message: 'bad' }), ts })
    await waitFor(() => notices().length === 1, 2000, 'notice')
    expect(Date.parse(notices()[0]?.created_at as string)).toBeLessThan(Date.now() + 60_000)
  })
})
