// Restart agent from the phone while the agent's bridge is down (supervisor/phone-restart.ts), against the real restart actor: the
// owner's signed tap restarts Main once, anything that is not provably the owner's restarts nothing, and the relay hears the truth.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_REQUEST_FILE,
  createDeviceKey,
  type HelperRestartReqT,
  type MainStatus,
  newUlid,
  signOwnerFrame,
} from '@talos-app/protocol'
import { runCli } from '../../src/cli.ts'
import { DeviceStore } from '../../src/devices.ts'
import { PhoneRestart, type PhoneRestartDeps } from '../../src/supervisor/phone-restart.ts'
import { restartActorWiring } from '../../src/supervisor/restart-wiring.ts'
import { postHelperRestart } from '../../src/system-post.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

const phoneKey = await createDeviceKey()
const strangerKey = await createDeviceKey()

async function rig(o: { actor?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'talos-phone-'))
  homes.push(home)
  const devices = join(home, 'devices.json')
  new DeviceStore(devices).pin(
    { id: phoneKey.deviceId, name: 'Phone', pubkey_jwk: phoneKey.publicJwk },
    new Date().toISOString(),
  )
  const calls: string[] = []
  const answers: HelperRestartReqT[] = []
  const x = { held: null as unknown, status: { phase: 'running' } as Partial<MainStatus> }
  const stoppedFlag = join(home, 'supervisor-stopped')
  const actor = restartActorWiring({
    holdsLock: () => true,
    firstStartRuns: () => false,
    startRuns: () => false,
    home,
    userHome: '/nohome/alex',
    audit: () => {},
    main: {
      status: () => ({ sessionId: null, restarts: [], ...x.status }),
      launchEnv: () => null,
      stop: async () => {
        calls.push('stop')
        x.status = { phase: 'stopped' }
      },
      start: async () => {
        calls.push('start')
        x.status = { phase: 'running' }
      },
    } as never,
    host: { clientActivities: async () => [] },
    stoppedFlag,
    readConfig: () => ({ error: 'none' }),
    resolveClaude: () => null,
    loginEnv: { current: () => null },
    extras: () => undefined,
    pinnedKey: (id) => new DeviceStore(devices).pinnedKey(id),
    closeBridge: async () => {},
    reviveBridge: async () => {},
    appTakesMain: async () => false,
  })
  const deps: PhoneRestartDeps = {
    home,
    now: () => Date.now() + 1000,
    // each look at the files is one turn of the supervisor's own loop
    sleep: async () => {
      if (o.actor !== false) await actor.tick()
    },
    audit: () => {},
    pinnedKey: (id) => new DeviceStore(devices).pinnedKey(id),
    active: () => true,
    call: async (body) => {
      if ('control_id' in body) answers.push(body)
      return { tap: 'control_id' in body ? null : x.held }
    },
  }
  const phone = new PhoneRestart(deps)
  const sign = (key = phoneKey, over: Record<string, unknown> = {}) =>
    signOwnerFrame(
      {
        v: 1,
        type: 'agent.recover',
        id: newUlid(),
        ts: new Date(Date.now() + 1_000).toISOString(),
        device_id: key.deviceId,
        control_id: newUlid(),
        action: 'restart',
        ...over,
      },
      key.privateKey,
    )
  const give = async (tap: unknown) => {
    x.held = tap
    await phone.poll()
    return answers.at(-1)
  }
  const settleActor = async () => {
    for (let i = 0; i < 3; i++) await actor.tick()
  }
  return {
    home,
    devices,
    calls,
    answers,
    x,
    sign,
    give,
    stoppedFlag,
    settleActor,
    file: join(home, AGENT_REQUEST_FILE),
  }
}

describe('the owner’s tap, fetched by the supervisor', () => {
  it('restarts Main once and says so; the same tap handed over again does nothing', async () => {
    const r = await rig()
    const tap = await r.sign()
    expect(await r.give(tap)).toEqual({ control_id: tap.control_id as string, outcome: 'restarting' })
    await r.settleActor()
    expect(r.calls).toEqual(['stop', 'start'])
    await r.give(tap)
    await r.settleActor()
    expect(r.calls).toEqual(['stop', 'start'])
    expect(r.answers).toHaveLength(1)
  })

  it('an unpaired device, and one that was revoked, are refused and nothing is written', async () => {
    const r = await rig({ actor: false })
    expect(await r.give(await r.sign(strangerKey))).toMatchObject({ outcome: 'not_paired' })
    const f = JSON.parse(readFileSync(r.devices, 'utf8'))
    for (const d of Object.values(f.devices) as Record<string, unknown>[]) d.revoked_at = new Date().toISOString()
    writeFileSync(r.devices, JSON.stringify(f))
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'not_paired' })
    expect(existsSync(r.file)).toBe(false)
  })

  it('a tap changed on the way, signed by another key, or unsigned is refused and nothing is written', async () => {
    const r = await rig({ actor: false })
    const tap = await r.sign()
    const forged = await r.sign(strangerKey, { device_id: phoneKey.deviceId })
    for (const bad of [
      { ...tap, control_id: newUlid() },
      { ...(await r.sign()), ts: new Date().toISOString() },
      { ...(await r.sign()), note: 'extra' },
      { ...forged, device_id: phoneKey.deviceId },
    ])
      expect(await r.give(bad)).toMatchObject({ outcome: 'bad_signature' })
    const said = r.answers.length
    const { osig: _o, ...unsigned } = await r.sign()
    await r.give(unsigned)
    expect(r.answers).toHaveLength(said)
    expect(existsSync(r.file)).toBe(false)
  })

  it('a request nobody takes is withdrawn, so it cannot fire later, and is not called a restart', async () => {
    const r = await rig({ actor: false })
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'not_taken' })
    expect(existsSync(r.file)).toBe(false)
  })
})

it('the call to the relay is signed with the bridge key; a relay without the route is a null, not an error', async () => {
  const home = join(mkdtempSync(join(tmpdir(), 'talos-phone-')), 'app')
  homes.push(join(home, '..'))
  const io = { out: () => {}, err: () => {}, prompt: async () => 'n', sleep: async () => {}, now: () => Date.now() }
  const env = { TALOS_APP_HOME: home }
  expect(await runCli(['init', '--relay-url', 'https://relay.example.com'], io, env)).toBe(0)
  const seen: { url: string; init: RequestInit }[] = []
  const relay = (status: number) =>
    (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({ tap: null }), { status })
    }) as unknown as typeof fetch
  expect(await postHelperRestart(env, {}, relay(200))).toEqual({ tap: null })
  expect(await postHelperRestart(env, {}, relay(404))).toBeNull()
  expect(seen[0]).toMatchObject({
    url: 'https://relay.example.com/bridge/restart',
    init: { method: 'POST', body: '{}' },
  })
  expect(new Headers(seen[0]?.init.headers).get('authorization')).toStartWith('TalosBridge ')
})
