// Main's restart on request on Linux (main-request.ts RestartActor, main-restart-check.ts): the request taken once, who asked,
// the reasons, the owner's tap, the restart followed to came_back or stalled, and main-restart-check.json as the Mac writes it.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_REQUEST_FILE,
  b64urlEncode,
  importDevicePrivateKey,
  type JwkP256T,
  jcs,
  MAIN_RESTART_CHECK_FILE,
  type MainStatus,
  newUlid,
  signOwnerFrame,
} from '@talos-app/protocol'
import { RestartActor, takeRequest } from '../../src/supervisor/main-request.ts'
import type { MainStateExtras } from '../../src/supervisor/main-state.ts'

const PROTO = join(import.meta.dir, '../../../../packages/protocol/fixtures')
const KEY = JSON.parse(readFileSync(join(PROTO, 'test-device-key.json'), 'utf8')) as {
  deviceId: string
  publicJwk: JwkP256T
  privateJwk: JsonWebKey
}
const WALL0 = Date.parse('2026-11-12T17:00:30.000Z')
const ID = (n: number) => `01KA00000000000000000000${String(n).padStart(2, '0')}`

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const okInputs = {
  configOk: true,
  agentDirExists: true,
  devChannels: true,
  approved: true,
  launchChannels: ['server:talos-app'],
  claudeFound: true,
  autoConfirmRestart: true,
  attached: false as boolean | null,
  sessionId: '0b8f4c3e-1d2a-4f5b-9c6d-7e8f9a0b1c2d' as string | null,
}

function setup(over: { launchedAtMs?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'talos-restart-'))
  dirs.push(home)
  const x = {
    home,
    now: 1000,
    wall: WALL0,
    status: {
      phase: 'running',
      panePid: 1,
      sessionId: okInputs.sessionId,
      restarts: [],
      bridgeLive: true,
    } as MainStatus,
    extras: undefined as MainStateExtras | undefined,
    inputs: { ...okInputs },
    ownerStopped: false,
    calls: [] as string[],
    posts: [] as string[],
    known: new Set<string>(['trip']),
    actor: null as unknown as RestartActor,
    /** A new supervisor over the same home (a restart): a new actor, its clock going on, launched now unless told. */
    restartSupervisor: (_launchedAtMs?: number) => {},
    write(o: Record<string, unknown>) {
      writeFileSync(join(home, AGENT_REQUEST_FILE), JSON.stringify(o))
    },
    agent(n: number, over: Record<string, unknown> = {}) {
      this.write({ v: 1, control_id: ID(n), action: 'restart', ts: this.wall - 1000, ...over })
    },
    async tick(s = 1) {
      this.now += s
      this.wall += s * 1000
      // the real stop is on Main's queue: Main is down by the next tick
      if (this.status.phase === 'stopping') this.status = { ...this.status, phase: 'stopped', panePid: null }
      await this.actor.tick()
      await new Promise<void>((r) => setImmediate(r))
    },
    file() {
      return JSON.parse(readFileSync(join(home, MAIN_RESTART_CHECK_FILE), 'utf8')) as Record<string, unknown>
    },
  }
  x.restartSupervisor = (launchedAtMs = x.wall) => {
    x.actor = new RestartActor({ ...deps, launchedAtMs })
  }
  const deps: ConstructorParameters<typeof RestartActor>[0] = {
    home,
    audit: () => {},
    now: () => x.now,
    wallMs: () => x.wall,
    launchedAtMs: over.launchedAtMs ?? WALL0 - 60_000,
    status: () => x.status,
    extras: () => x.extras,
    inputs: async () => x.inputs,
    ownerStopped: () => x.ownerStopped,
    stop: async () => {
      x.calls.push('stop')
      x.status = { ...x.status, phase: 'stopping' }
    },
    start: async () => {
      x.calls.push('start')
      x.status = { ...x.status, phase: 'starting', panePid: 2 }
    },
    pinnedKey: (id) => (id === KEY.deviceId ? KEY.publicJwk : undefined),
    knownThread: (id) => x.known.has(id),
    post: async (t) => {
      x.posts.push(t)
    },
  }
  x.actor = new RestartActor(deps)
  return Object.assign(x, { deps })
}

/** A fresh owner's request, signed with the test key at the wall clock (+ `aheadMs`), as the bridge writes one from the phone. */
async function signedOwnerAt(x: ReturnType<typeof setup>, controlId: string, aheadMs = 0) {
  const priv = await importDevicePrivateKey(KEY.privateJwk)
  const signed = await signOwnerFrame(
    {
      v: 1,
      type: 'agent.recover',
      id: newUlid(),
      ts: new Date(x.wall + aheadMs).toISOString(),
      control_id: controlId,
      action: 'restart',
      device_id: KEY.deviceId,
    },
    priv,
  )
  const { osig, ...rest } = signed
  const file = {
    v: 1,
    control_id: controlId,
    action: 'restart',
    ts: x.wall,
    proof: { device_id: KEY.deviceId, osig, signed_b64url: b64urlEncode(new TextEncoder().encode(jcs(rest))) },
  }
  writeFileSync(join(x.home, AGENT_REQUEST_FILE), JSON.stringify(file))
  return file
}
/** Ticks until a restart the actor began has Main running again. */
async function cameBack(x: ReturnType<typeof setup>) {
  await x.tick()
  x.status = { ...x.status, phase: 'running' }
  await x.tick()
}

describe('the supervisor ticks every second while a restart is still closing the bridge or starting Main', () => {
  /** An owner's restart held open where the test says; `overlap` is the 1 s timer, which does not wait for the tick before it. */
  async function held(stop?: (x: ReturnType<typeof setup>) => Promise<void>) {
    const close = Promise.withResolvers<void>()
    const start = Promise.withResolvers<void>()
    const x = setup()
    x.deps.bridgeBroken = () => true
    x.deps.closeBridge = () => close.promise
    x.deps.reviveBridge = async () => {
      x.calls.push('revive')
    }
    x.deps.start = async () => {
      x.calls.push('start')
      await start.promise
    }
    if (stop) x.deps.closeBridgeMs = 20 // its first tick waits for a close that the test resolves only afterwards
    if (stop)
      x.deps.stop = async () => {
        x.calls.push('stop')
        await stop(x)
      }
    await signedOwnerAt(x, ID(1))
    if (stop)
      await x.tick().catch(() => {}) // the supervisor's loop logs a tick that throws
    else {
      await x.tick()
      expect(x.calls).toEqual(['stop'])
    }
    const ticks: Array<Promise<void>> = []
    const overlap = async (n: number) => {
      for (let i = 0; i < n; i++) ticks.push(x.tick())
      await new Promise<void>((r) => setImmediate(r))
    }
    return { x, close, start, overlap, settle: () => Promise.all(ticks) }
  }

  it('the owner’s Stop while the bridge closes wins: Main is not started, and the closed bridge is still brought back', async () => {
    const { x, close, overlap, settle } = await held()
    await overlap(2)
    x.ownerStopped = true
    await overlap(1)
    close.resolve()
    await settle()
    await x.tick()
    expect(x.calls).toEqual(['stop', 'revive'])
    expect(x.posts).toEqual([])
  })

  it('a Main that does not end, or a stop that fails, still gets the closed bridge back, once; Main starts when it is down', async () => {
    for (const fails of [false, true]) {
      const { x, close, start } = await held(async (y) => {
        y.status = { ...y.status, phase: 'blocked' }
        if (fails) throw new Error('stop failed')
      })
      close.resolve()
      start.resolve()
      await x.tick()
      await x.tick()
      expect(x.calls).toEqual(['stop', 'revive'])
      x.status = { ...x.status, phase: 'stopped', panePid: null }
      await x.tick()
      expect(x.calls).toEqual(['stop', 'revive', 'start'])
    }
  })
})

describe('the supervisor lock: a supervisor that does not hold it neither stops nor starts Main', () => {
  it('lost while the request is decided: Main is not stopped', async () => {
    const x = setup()
    let mine = true
    x.deps.holdsLock = () => mine
    x.deps.inputs = async () => {
      mine = false
      return x.inputs
    }
    x.agent(1)
    await x.tick()
    await x.tick()
    expect(x.calls).toEqual([])
  })
})

describe('the request file (main-request.ts)', () => {
  it('a link, a folder or a big file is never read (and is still taken away)', () => {
    const x = setup()
    const target = join(x.home, 'elsewhere.json')
    writeFileSync(target, JSON.stringify({ v: 1, control_id: ID(1), action: 'restart', ts: WALL0 }))
    symlinkSync(target, join(x.home, AGENT_REQUEST_FILE))
    expect(takeRequest(x.home)).toMatchObject({ kind: 'invalid' })
    expect(existsSync(target)).toBe(true) // the link's target is untouched
    mkdirSync(join(x.home, AGENT_REQUEST_FILE))
    expect(takeRequest(x.home)).toMatchObject({ kind: 'invalid' })
    writeFileSync(join(x.home, AGENT_REQUEST_FILE), `{"v":1,"pad":"${'x'.repeat(5000)}"}`)
    expect(takeRequest(x.home)).toMatchObject({ kind: 'invalid' })
  })
})

describe('a session’s request (no proof)', () => {
  it('the gap: a second within 2 minutes is too_soon (neither stamp moves on a refusal); 3 an hour, then restart_limit', async () => {
    const x = setup()
    x.agent(1)
    await x.tick()
    await x.tick()
    x.status = { ...x.status, phase: 'running' }
    await x.tick()
    x.agent(2)
    await x.tick(30)
    expect(x.file().last).toMatchObject({ control_id: ID(2), outcome: 'refused', detail: 'too_soon' })
    for (const n of [3, 4]) {
      x.agent(n)
      await x.tick(130)
      await x.tick()
      x.status = { ...x.status, phase: 'running' }
      await x.tick()
      expect(x.file().last, String(n)).toMatchObject({ control_id: ID(n), outcome: 'came_back' })
    }
    x.agent(5)
    await x.tick(130)
    expect(x.file().last).toMatchObject({ control_id: ID(5), outcome: 'refused', detail: 'restart_limit' })
    expect(x.calls.filter((c) => c === 'stop')).toHaveLength(3)
  })
})

describe('persistent replay protection', () => {
  it('a used tap does not come back after a restart with both proof files deleted (the actor keeps them too)', async () => {
    const x = setup()
    const file = await signedOwnerAt(x, ID(31), 3_000)
    await x.tick()
    await cameBack(x)
    expect(x.calls.filter((c) => c === 'stop')).toHaveLength(1)
    x.agent(32) // another request handled since, so the replay is not merely "the last id again"
    await x.tick()
    rmSync(join(x.home, 'restart-proofs-used.json'))
    rmSync(join(x.home, 'restart-proof-mark.json'))
    x.restartSupervisor(x.wall - 2_000) // started before the tap's signed time
    writeFileSync(join(x.home, AGENT_REQUEST_FILE), JSON.stringify({ ...file, ts: x.wall }))
    await x.tick(130)
    expect(x.calls.filter((c) => c === 'stop')).toHaveLength(1)
  })
  it('a proof whose use could not be written down is not the owner’s word (checked like a session’s)', async () => {
    const x = setup()
    mkdirSync(join(x.home, 'restart-proofs-used.json')) // the write fails
    x.inputs.attached = true
    await signedOwnerAt(x, ID(43))
    await x.tick()
    expect(x.calls).toEqual([])
    expect(x.file().last).toMatchObject({ outcome: 'refused', detail: 'someone_typing' })
  })
})

describe('unreadable restart state', () => {
  const state = (x: ReturnType<typeof setup>, text: string) => writeFileSync(join(x.home, 'restart-actor.json'), text)

  it('an unreadable restart-actor.json holds a session’s request as if a restart had just happened at the cap; the owner’s tap is not held', async () => {
    for (const bad of ['dir', '{"v":1,']) {
      const x = setup()
      if (bad === 'dir') mkdirSync(join(x.home, 'restart-actor.json'))
      else state(x, bad)
      x.restartSupervisor(x.wall - 5_000)
      x.agent(1)
      await x.tick()
      expect(x.calls, bad).toEqual([])
      expect(x.file().last, bad).toMatchObject({ outcome: 'refused', detail: 'too_soon' })
      // after the gap, the cap: still refused within the hour
      x.agent(2)
      await x.tick(130)
      expect(x.file().last, bad).toMatchObject({ outcome: 'refused', detail: 'restart_limit' })
      // the owner's tap goes
      await signedOwnerAt(x, ID(3))
      await x.tick()
      expect(x.calls, bad).toEqual(['stop'])
    }
    // no file at all is a first run, not unreadable
    const y = setup()
    y.agent(1)
    await y.tick()
    expect(y.calls).toEqual(['stop'])
  })
})
