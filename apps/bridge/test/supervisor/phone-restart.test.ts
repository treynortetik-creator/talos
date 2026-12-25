// Restart agent from the phone while the agent's bridge is down (supervisor/phone-restart.ts), against the real restart actor: the
// owner's signed tap restarts Main once, anything that is not provably the owner's restarts nothing, and the relay hears the truth.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import { restartActorWiring, shouldAskForPhoneRestart } from '../../src/supervisor/restart-wiring.ts'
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
  const x = { held: null as unknown, ahead: 0, active: true, status: { phase: 'running' } as Partial<MainStatus> }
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
  await Bun.sleep(5) // a request stamped before the actor's own start is not acted on, and the two clocks round apart
  const deps: PhoneRestartDeps = {
    home,
    now: () => Date.now() + x.ahead,
    // each look at the files is one turn of the supervisor's own loop
    sleep: async () => {
      if (o.actor !== false) await actor.tick()
    },
    audit: () => {},
    pinnedKey: (id) => new DeviceStore(devices).pinnedKey(id),
    active: () => x.active,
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

  it('a second tap right after a restart is refused by the Mac’s own two minutes: it cannot loop', async () => {
    const r = await rig()
    await r.give(await r.sign())
    await r.settleActor()
    for (let i = 0; i < 3; i++) {
      const again = await r.sign(phoneKey, { ts: new Date(Date.now() + 2_000 + i * 1_000).toISOString() })
      expect((await r.give(again)) as unknown).toMatchObject({ outcome: 'too_soon' })
      await r.settleActor()
    }
    expect(r.calls).toEqual(['stop', 'start'])
  })

  it('a tap the relay kept back until after a newer one restarted the agent is refused, however long ago that was', async () => {
    const r = await rig()
    const kept = await r.sign()
    const newer = await r.sign(phoneKey, { ts: new Date(Date.now() + 2_000).toISOString() })
    await r.give(newer)
    await r.settleActor()
    expect(await r.give(kept)).toMatchObject({ outcome: 'superseded' })
    expect(existsSync(r.file)).toBe(false)
    await r.settleActor()
    expect(r.calls).toEqual(['stop', 'start'])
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

  it('only a restart is taken: the owner’s signed stop, start or another frame is not', async () => {
    const r = await rig({ actor: false })
    for (const over of [{ action: 'stop' }, { action: 'start' }, { action: 'restore_last_good' }, { type: 'message' }])
      await r.give(await r.sign(phoneKey, over))
    for (const junk of ['restart', 7, [], {}]) await r.give(junk)
    expect(r.answers).toEqual([])
    expect(existsSync(r.file)).toBe(false)
  })

  it('an old tap, or one dated far ahead, is refused', async () => {
    const r = await rig({ actor: false })
    r.x.ahead = 5 * 60_000 + 2_000
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'clock_off' })
    r.x.ahead = -(2 * 60_000 + 2_000)
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'clock_off' })
    expect(existsSync(r.file)).toBe(false)
  })

  it('the owner’s Stop at the Mac stands, and the phone is told that', async () => {
    const r = await rig()
    writeFileSync(r.stoppedFlag, '')
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'owner_stopped' })
    await r.settleActor()
    expect(r.calls).toEqual([])
  })

  it('a request nobody takes is withdrawn, so it cannot fire later, and is not called a restart', async () => {
    const r = await rig({ actor: false })
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'not_taken' })
    expect(existsSync(r.file)).toBe(false)
  })

  it('a request that cannot be saved, or a supervisor that is ending, says nothing was restarted', async () => {
    const r = await rig({ actor: false })
    mkdirSync(r.file)
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'not_saved' })
    rmSync(r.file, { recursive: true })
    r.x.active = false
    expect(await r.give(await r.sign())).toMatchObject({ outcome: 'not_taken' })
    expect(existsSync(r.file)).toBe(false)
  })

  it('a relay without the route (null), or one with nothing held, is quiet', async () => {
    const r = await rig({ actor: false })
    await r.give(null)
    expect(r.answers).toEqual([])
  })
})

describe('when the supervisor asks at all', () => {
  const ask = async (o: { status?: Record<string, unknown>; paneRunBy?: 'app'; app?: boolean | undefined }) => {
    const { home } = await rig()
    if (o.status)
      writeFileSync(
        join(home, 'status.json'),
        JSON.stringify({
          v: 1,
          pid: process.pid,
          started_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          mode: 'live',
          instance: 'i',
          bridge_version: '0',
          relay: { connected: true, last_connect_at: null, last_close_code: null },
          ...o.status,
        }),
      )
    return shouldAskForPhoneRestart({
      home,
      main: { status: () => ({ ...(o.paneRunBy ? { paneRunBy: o.paneRunBy } : {}) }) as MainStatus },
      appRunning: async () => o.app,
    })
  }
  it('with no bridge, yes; for a CLI agent only while the Mac app is there to act on it', async () => {
    expect(await ask({})).toBe(true)
    expect(await ask({ paneRunBy: 'app', app: true })).toBe(true)
    expect(await ask({ paneRunBy: 'app', app: false })).toBe(false)
    expect(await ask({ paneRunBy: 'app', app: undefined })).toBe(false)
  })
  it('not while the bridge is connected, nor on a computer whose place a newer one took', async () => {
    expect(await ask({ status: {} })).toBe(false)
    expect(await ask({ status: { relay: { connected: false, last_connect_at: null, last_close_code: null } } })).toBe(
      true,
    )
    expect(await ask({ status: { mode: 'superseded', pid: 2 ** 22 + 1 } })).toBe(false)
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
