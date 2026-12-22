// #2181: an SDK agent the owner stopped on the Mac, with the Mac app holding the pane (nobody here takes the request): the phone is
// told the agent was stopped there (`owner_stopped`), not "did not act, try again in a minute" (`not_taken`).
import { afterEach, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_REQUEST_FILE,
  createDeviceKey,
  type HelperRestartReqT,
  newUlid,
  signOwnerFrame,
} from '@talos-app/protocol'
import { DeviceStore } from '../../src/devices.ts'
import { PhoneRestart, type PhoneRestartDeps } from '../../src/supervisor/phone-restart.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const phoneKey = await createDeviceKey()

async function answerFor(ownerStopped: (() => boolean) | undefined) {
  const home = mkdtempSync(join(tmpdir(), 'talos-stopped-'))
  homes.push(home)
  new DeviceStore(join(home, 'devices.json')).pin(
    { id: phoneKey.deviceId, name: 'Phone', pubkey_jwk: phoneKey.publicJwk },
    new Date().toISOString(),
  )
  const tap = await signOwnerFrame(
    {
      v: 1,
      type: 'agent.recover',
      id: newUlid(),
      ts: new Date(Date.now() + 1_000).toISOString(),
      device_id: phoneKey.deviceId,
      control_id: newUlid(),
      action: 'restart',
    },
    phoneKey.privateKey,
  )
  let held: unknown = tap
  const answers: HelperRestartReqT[] = []
  const deps: PhoneRestartDeps = {
    home,
    now: () => Date.now(),
    sleep: async () => {}, // nobody takes the request: every look finds it where it was
    audit: () => {},
    pinnedKey: (id) => new DeviceStore(join(home, 'devices.json')).pinnedKey(id),
    active: () => true,
    ...(ownerStopped ? { ownerStopped } : {}),
    call: async (body) => {
      if ('control_id' in body) {
        answers.push(body)
        return null
      }
      const tapNow = held
      held = null
      return { tap: tapNow }
    },
  }
  await new PhoneRestart(deps).poll()
  expect(existsSync(join(home, AGENT_REQUEST_FILE))).toBe(false) // withdrawn: it must not fire later
  return answers[0]?.outcome
}

it('an owner-stopped agent that nobody restarts is answered owner_stopped', async () => {
  expect(await answerFor(() => true)).toBe('owner_stopped')
})
it('anything else nobody took is still not_taken', async () => {
  expect(await answerFor(() => false)).toBe('not_taken')
  expect(await answerFor(undefined)).toBe('not_taken')
})
