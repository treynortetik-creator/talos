// A bridge with a second device, the first one already marked revoked here: the command does that before it asks the bridge.
import { addPinnedDevice, startHarness } from './helpers.ts'

export async function twoDevices() {
  const h = await startHarness()
  const first = Object.keys(h.pinned)[0] as string
  addPinnedDevice(h.home)
  h.bridge.ctx.devices.revoke(first, new Date().toISOString())
  h.relay.peers.publicOrigin = 'https://a.example.com'
  return { h, first }
}

/** The three requests that hand out or take away access, with the command each one is. */
export const accessAsks = (id: string): [string, Record<string, unknown>, string][] => [
  ['peer_create', { name: 'alice' }, 'peer create'],
  ['peer_rotate', { name: 'alice' }, 'peer rotate'],
  ['devices_revoke', { id }, 'devices revoke'],
]
