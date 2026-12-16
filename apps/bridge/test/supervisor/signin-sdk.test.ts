// Sign-in on the SDK runtime: "signed out?" comes from the no-call account probe (never a terminal screen), a session whose sign-in
// ran out raises ONE card for all of them, and the card clears once the login itself has ended well. Every dependency is a fake: no
// real `claude auth login`, no model call, no tmux pane.
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SIGNIN_FILES } from '@talos-app/protocol'
import {
  AuthExpiry,
  SIGN_IN_ON_COMPUTER_LINE,
  SIGNED_OUT_LINE,
  watchAuthExpiry,
} from '../../src/sdk-thread/auth-expiry.ts'
import type { LoginPty } from '../../src/supervisor/signin.ts'
import { SignInDesk } from '../../src/supervisor/signin-desk.ts'
import { KEYCHAIN_SERVICE, keychainStamp, signInDriverFor } from '../../src/supervisor/signin-wiring.ts'

const dirs: string[] = []
beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  jest.useRealTimers()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-signin-sdk-'))
  dirs.push(d)
  return d
}
const GOOD = 'GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#state'
const LINK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'

// Let the sign-in loop rearm between timer firings.
async function elapse(ms: number) {
  for (let left = ms; left > 0; left -= 10) {
    jest.advanceTimersByTime(Math.min(left, 10))
    await Promise.resolve()
  }
}

async function until(cond: () => boolean, ms = 4000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await elapse(10)
  }
}

async function drive<T>(promise: Promise<T>): Promise<T> {
  let done = false
  const result = promise.finally(() => {
    done = true
  })
  await until(() => done)
  return result
}

type Opts = {
  runtime: 'cli' | 'sdk'
  probe: { v: boolean | null; gate?: Promise<void> }
  /** The pane screen's verdict for Main (the CLI path). */
  screenOut?: boolean
  startLogins?: boolean
  limitMs?: number
  /** Replaces the credentials stamp (the Mac's keychain reader, or none). */
  tokenStamp?: () => string | null | Promise<string | null>
  /** Runs inside the first thread restart (a report that arrives during the restarts). */
  duringRestart?: () => void
}

function rig(o: Opts) {
  const home = tmp()
  const calls: string[] = []
  const spawned: string[] = []
  const probes = { n: 0 }
  const clock = { t: 1_000_000 }
  let exit: number | null = null
  let token = 'old'
  const shown: string[] = []
  const killed = { n: 0 }
  const pty: LoginPty = {
    rows: () => [
      'Opening browser to sign in...',
      `If the browser did not open, visit: ${LINK}`,
      'Paste code here if prompted > ',
      ...shown,
    ],
    write: () => true,
    alive: () => exit === null,
    exitCode: () => exit,
    kill: () => void killed.n++,
    pid: null,
  }
  let first = true
  const driver = signInDriverFor({
    home,
    env: () => ({ HOME: '/home/alex', PATH: '/usr/bin' }),
    // Never a real binary: a host with Claude Code installed would answer the status probe (signed in) and change the test.
    claude: () => join(home, 'no-claude-here'),
    main: {
      signedOut: () => o.screenOut === true,
      status: () => ({ phase: 'running' }) as never,
      stop: async () => void calls.push('main:stop'),
      start: async () => void calls.push('main:start'),
    },
    stoppedFlag: join(home, 'stopped'),
    runtime: () => o.runtime,
    login: () => {
      spawned.push('login')
      return pty
    },
    probe: async () => {
      probes.n++
      await o.probe.gate
      return o.probe.v
    },
    threads: () => [],
    workers: {
      entry: () => undefined,
      restart: async (id) => {
        calls.push(`thread:${id}`)
        if (first) o.duringRestart?.()
        first = false
      },
    },
    audit: (e) => void calls.push(`audit:${e}`),
    startLogins: () => o.startLogins ?? true,
    now: () => clock.t,
    limitMs: o.limitMs ?? 20_000,
    tokenStamp: o.tokenStamp ?? (() => token),
  })
  const desk = new SignInDesk({ home, signIn: driver, pinnedKey: () => undefined, audit: () => {} })
  const card = () => {
    const f = join(home, SIGNIN_FILES.state)
    return existsSync(f)
      ? (JSON.parse(readFileSync(f, 'utf8')) as { prompt?: { url: string }; last?: { outcome: string } })
      : null
  }
  const mainRestarted = () => calls.includes('main:start')
  return {
    driver,
    desk,
    calls,
    spawned,
    probes,
    clock,
    card,
    mainRestarted,
    /** The login ends with `c`; a new token has been written by then unless the test says it was not. */
    exitLogin: (c: number, newToken = true) => {
      if (newToken) token = 'new'
      exit = c
    },
    writeToken: () => {
      token = 'new'
    },
    showRejection: (line = 'Invalid code. Please try again.') => void shown.push(line),
    killed,
    probeSays: (v: boolean | null) => {
      o.probe.v = v
    },
  }
}

async function finishLogin(r: ReturnType<typeof rig>) {
  await until(() => r.driver.link() !== null)
  expect((await drive(r.driver.submitCode(GOOD))).ok).toBe(true)
}

describe('the sdk runtime: the probe decides, no screen and no pane', () => {
  it('two signed-out probes 15 seconds apart start a login and the card carries the link; a probe-only login restarts nobody', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: false } })
    await r.driver.tick()
    expect(r.spawned).toEqual([]) // one answer is not enough
    r.clock.t += 16_000
    await r.driver.tick()
    await until(() => r.driver.link() !== null)
    await r.desk.tick()
    expect(r.spawned).toEqual(['login'])
    expect(r.card()?.prompt?.url).toBe(LINK)
    await finishLogin(r)
    r.probeSays(true) // the account now answers signed in
    r.exitLogin(0)
    await drive(r.driver.settled())
    await r.desk.tick()
    expect(r.card()?.last?.outcome).toBe('signed_in')
    expect(r.card()?.prompt).toBeUndefined()
    expect(r.mainRestarted()).toBe(false)
    expect(r.calls.filter((c) => c.startsWith('thread:'))).toEqual([])
  })

  it('a probe that flaps false then true starts no login and restarts nothing', async () => {
    const o = { v: false as boolean | null }
    const f = rig({ runtime: 'sdk', probe: o })
    await f.driver.tick()
    o.v = true
    f.clock.t += 16_000
    await f.driver.tick()
    f.clock.t += 16_000
    await f.driver.tick()
    expect(f.spawned).toEqual([])
    expect(f.calls.filter((c) => c.startsWith('main:') || c.startsWith('thread:'))).toEqual([])
  })

  it('probe says signed in: no login and no card, even when a stale flag says signed out and no pane exists', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, screenOut: true })
    await r.driver.tick()
    await r.desk.tick()
    expect(r.spawned).toEqual([])
    expect(r.card()).toBeNull()
  })

  it('probe that cannot say (null) starts nothing by itself, but a report still starts a login (the other signals decide)', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: null } })
    await r.driver.tick()
    expect(r.spawned).toEqual([])
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await until(() => r.driver.link() !== null)
    expect(r.spawned).toEqual(['login'])
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('one probe at a time: three ticks while a slow probe is pending spawn exactly one', async () => {
    let open = () => {}
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const r = rig({ runtime: 'sdk', probe: { v: true, gate } })
    const ticks = [r.driver.tick(), r.driver.tick(), r.driver.tick()]
    await elapse(30)
    expect(r.probes.n).toBe(1)
    open()
    await Promise.all(ticks)
    expect(r.probes.n).toBe(1)
  })

  it('a stale flag the probe has cleared is not probed every 15 seconds: the five-minute pace returns', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, screenOut: true })
    await r.driver.tick()
    r.clock.t += 20_000
    await r.driver.tick()
    r.clock.t += 20_000
    await r.driver.tick()
    expect(r.probes.n).toBe(1)
    r.clock.t += 300_000
    await r.driver.tick()
    expect(r.probes.n).toBe(2)
  })
})

describe('the cli runtime keeps the screen path', () => {
  it('a signed-out Main (the pane screen) starts a login even though the probe says signed in, and the probe is never asked', async () => {
    const r = rig({ runtime: 'cli', probe: { v: true }, screenOut: true })
    await r.driver.tick()
    await until(() => r.driver.link() !== null)
    expect(r.spawned).toEqual(['login'])
    expect(r.probes.n).toBe(0)
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('a signed-in pane screen starts nothing, whatever the probe would say', async () => {
    const r = rig({ runtime: 'cli', probe: { v: false }, screenOut: false })
    await r.driver.tick()
    expect(r.spawned).toEqual([])
    expect(r.probes.n).toBe(0)
  })
})

describe('authentication_failed in a turn is the truth', () => {
  it('the probe says signed in, a thread reports, and a login and one card still follow; the probe alone does not end it', async () => {
    const tokenStamp = mock(() => 'old')
    const r = rig({ runtime: 'sdk', probe: { v: true }, tokenStamp })
    expect(r.driver.expired('t1')).toBe('card')
    await r.driver.tick()
    await until(() => r.driver.link() !== null)
    await r.desk.tick()
    expect(r.spawned).toEqual(['login'])
    expect(r.card()?.prompt?.url).toBe(LINK)
    await finishLogin(r)
    const reads = tokenStamp.mock.calls.length
    await until(() => tokenStamp.mock.calls.length > reads)
    expect(r.driver.state().phase).toBe('waiting')
    tokenStamp.mockReturnValue('new')
    r.exitLogin(0) // the login itself took the code
    await drive(r.driver.settled())
    await r.desk.tick()
    expect(r.card()?.last?.outcome).toBe('signed_in')
    expect(r.calls).toContain('thread:t1')
  })

  it('the exit code is only a hint: exits non-zero and the probe then says signed in is done, and the card clears', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await finishLogin(r)
    await r.desk.tick()
    expect(r.card()?.prompt).toBeDefined()
    r.exitLogin(1)
    await drive(r.driver.settled())
    await r.desk.tick()
    expect(r.card()?.last?.outcome).toBe('signed_in')
    expect(r.card()?.prompt).toBeUndefined()
    expect(r.calls).toContain('thread:t1')
  })

  it('exits 0 but the probe says signed out (or cannot say): not done', async () => {
    for (const says of [false, null] as const) {
      const r = rig({ runtime: 'sdk', probe: { v: says } })
      r.driver.expiry.report('t1')
      await r.driver.tick()
      await finishLogin(r)
      r.exitLogin(0)
      await until(() => r.driver.state().phase !== 'waiting' || r.spawned.length > 1, 3000).catch(() => {})
      expect(r.driver.state().phase).not.toBe('signed_in')
      expect(r.calls).not.toContain('thread:t1')
      r.driver.cancel()
      await drive(r.driver.settled())
    }
  })

  it('R3-5 A: a wrong code shown while the login still runs is not a sign-in, though the probe says signed in', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await finishLogin(r)
    r.showRejection()
    await elapse(900)
    expect(r.driver.state().phase).not.toBe('signed_in')
    expect(r.calls).not.toContain('thread:t1')
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('R3-5 B: a login that ends before any code is not a sign-in, though the probe says signed in', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await until(() => r.driver.link() !== null)
    r.exitLogin(1)
    await elapse(900)
    expect(r.driver.state().phase).not.toBe('signed_in')
    expect(r.calls).not.toContain('thread:t1')
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('R3-5 C: a wrong code that ends the login with exit 1 is not a sign-in, though the probe says signed in', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await finishLogin(r)
    r.showRejection()
    r.exitLogin(1, false)
    await elapse(900)
    expect(r.driver.state().phase).not.toBe('signed_in')
    expect(r.calls).not.toContain('thread:t1')
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('retries an HTTP-rejected code even when another process changes the credentials', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expired('t1')
    await r.driver.tick()
    try {
      await finishLogin(r)
      r.writeToken()
      r.showRejection('Error: request failed with status 400')
      r.exitLogin(1, false)
      await until(() => r.driver.state().phase === 'signed_in' || r.spawned.length > 1)
      expect(r.driver.state()).toMatchObject({ phase: 'waiting', error: 'wrong_code' })
      expect(r.calls).not.toContain('thread:t1')
    } finally {
      r.driver.cancel()
      await drive(r.driver.settled())
    }
  })

  it('R3-5 D: the credentials unchanged after the code is no proof, even for exit 0', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await finishLogin(r)
    r.exitLogin(0, false)
    await elapse(900)
    expect(r.driver.state().phase).not.toBe('signed_in')
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('R3-3: still alive, but new credentials after the code and the probe says signed in: accepted, and the login is ended', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await finishLogin(r)
    r.writeToken()
    await drive(r.driver.settled())
    expect(r.killed.n).toBeGreaterThan(0)
    expect(r.calls).toContain('thread:t1')
  })

  it('no readable stamp (a Mac item that is missing): exit 0 with a code typed is the proof; exit 1 is not', async () => {
    const good = rig({ runtime: 'sdk', probe: { v: true }, tokenStamp: () => null })
    good.driver.expiry.report('t1')
    await good.driver.tick()
    await finishLogin(good)
    good.exitLogin(0, false)
    await drive(good.driver.settled())
    expect(good.calls).toContain('thread:t1')
    const bad = rig({ runtime: 'sdk', probe: { v: true }, tokenStamp: () => null })
    bad.driver.expiry.report('t1')
    await bad.driver.tick()
    await finishLogin(bad)
    bad.exitLogin(1, false)
    await elapse(900)
    expect(bad.driver.state().phase).not.toBe('signed_in')
    bad.driver.cancel()
    await drive(bad.driver.settled())
  })

  it('the keychain item date: changed after the code is done, unchanged is not', async () => {
    for (const changes of [true, false]) {
      let mdat = '20261205113313Z'
      const run = async () => ({ code: 0, stdout: `keychain: x\n    "mdat"<timedate>="${mdat}"\n` })
      const r = rig({ runtime: 'sdk', probe: { v: true }, tokenStamp: () => keychainStamp(run) })
      r.driver.expiry.report('t1')
      await r.driver.tick()
      await finishLogin(r)
      if (changes) mdat = '20261205114500Z'
      r.exitLogin(0, false)
      if (changes) {
        await drive(r.driver.settled())
        expect(r.calls).toContain('thread:t1')
      } else {
        await elapse(900)
        expect(r.driver.state().phase).not.toBe('signed_in')
        r.driver.cancel()
        await drive(r.driver.settled())
      }
    }
  })

  it('ten threads reporting in the window say the line once and start one login', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: false } })
    const said = Array.from({ length: 10 }, (_, i) => r.driver.expired(`t${i}`)).filter(Boolean)
    expect(said).toEqual(['card'])
    await r.driver.tick()
    await r.driver.tick()
    await until(() => r.driver.link() !== null)
    expect(r.spawned).toEqual(['login'])
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('every thread that reported is restarted after the sign-in, then the list is empty', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: false } })
    for (const id of ['a', 'b', 'c']) r.driver.expiry.report(id)
    await r.driver.tick()
    await finishLogin(r)
    r.probeSays(true)
    r.exitLogin(0)
    await drive(r.driver.settled())
    expect(r.calls.filter((c) => c.startsWith('thread:')).sort()).toEqual(['thread:a', 'thread:b', 'thread:c'])
    expect(r.driver.expiry.threads()).toEqual([])
  })

  it('a report that arrives during the restarts stays for the next look', async () => {
    let late = () => {}
    const x = rig({ runtime: 'sdk', probe: { v: false }, duringRestart: () => late() })
    late = () => void x.driver.expiry.report('late')
    x.driver.expiry.report('a')
    await x.driver.tick()
    await finishLogin(x)
    x.probeSays(true)
    x.exitLogin(0)
    await drive(x.driver.settled())
    expect(x.calls).toContain('thread:a')
    expect(x.driver.expiry.threads()).toEqual(['late'])
  })

  it('a thread that reports again during the restarts stays on the list (R2-4)', async () => {
    let again = () => {}
    const x = rig({ runtime: 'sdk', probe: { v: false }, duringRestart: () => again() })
    again = () => void x.driver.expiry.report('a')
    x.driver.expiry.report('a')
    await x.driver.tick()
    await finishLogin(x)
    x.probeSays(true)
    x.exitLogin(0)
    await drive(x.driver.settled())
    expect(x.driver.expiry.threads()).toEqual(['a'])
    // and the window's memory is not reset while an entry remains: the next report in the window is not told again
    expect(x.driver.expired('b')).toBeNull()
  })

  it('snapshot clearing: only entries stamped no later than the snapshot go', () => {
    const e = new AuthExpiry()
    e.report('a')
    const snap = e.take()
    e.report('a')
    e.report('b')
    e.clear(snap)
    expect(e.threads().sort()).toEqual(['a', 'b'])
  })

  it('a thread called "main" is a thread, not Main', () => {
    const e = new AuthExpiry()
    e.report('main')
    expect(e.threads()).toEqual(['main'])
    expect(e.main()).toBe(false)
    e.reportMain()
    expect(e.main()).toBe(true)
    e.clear({ ...e.take(), threads: [] })
    expect(e.threads()).toEqual(['main'])
  })

  it('the window: a report after it is told again', () => {
    let now = 0
    const e = new AuthExpiry(() => now, 1000)
    expect(e.reportMain()).toBe(true)
    expect(e.report('t1')).toBe(false)
    now = 1500
    expect(e.report('t2')).toBe(true)
  })
})

describe('a report does not outlive the owner signing in on the computer (R2-1)', () => {
  it('a computer answer is not kept: when sign-in becomes possible later there is no login and no card', async () => {
    const o = { runtime: 'sdk' as const, probe: { v: true }, startLogins: false }
    const r = rig(o)
    expect(r.driver.expired('t1')).toBe('computer')
    expect(r.driver.expiry.threads()).toEqual([])
    o.startLogins = true // a phone can take a code again, or the backoff ended
    r.clock.t += 60_000
    await r.driver.tick()
    await r.desk.tick()
    expect(r.spawned).toEqual([])
    expect(r.card()).toBeNull()
  })

  it('R3-1: a computer answer, a tick, then another failing turn inside the window: no second line', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, startLogins: false })
    expect(r.driver.expired('t1')).toBe('computer')
    r.clock.t += 60_000
    await r.driver.tick()
    expect(r.driver.expired('t2')).toBeNull()
    r.clock.t += 11 * 60_000
    await r.driver.tick()
    expect(r.driver.expired('t3')).toBe('computer') // after the window it is told again
  })

  it('R3-2: an ignored card times out and its report lapses; once the backoff ends a later report can raise a card again', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, limitMs: 300 })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await until(() => r.driver.state().phase === 'failed')
    r.clock.t += 11 * 60_000
    await r.driver.tick() // the report has lapsed: the clean spell, with the failure noted first
    expect(r.driver.expiry.threads()).toEqual([])
    r.clock.t += 11 * 60_000
    expect(r.driver.expired('t2')).toBe('card')
    await r.driver.tick()
    await until(() => r.spawned.length === 2)
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('three ignored cards exhaust the tries even when each report lapses', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, limitMs: 300 })
    for (let i = 0; i < 3; i++) {
      expect(r.driver.expired('t1')).toBe('card')
      await r.driver.tick()
      await drive(r.driver.settled())
      expect(r.driver.state()).toEqual({ phase: 'failed', why: 'timed_out' })
      r.clock.t += 11 * 60_000
      await r.driver.tick()
      r.clock.t += 11 * 60_000
    }
    expect(r.driver.expired('t2')).toBe('computer')
    await r.driver.tick()
    expect(r.spawned).toHaveLength(3)
  })

  it('a report older than the window lapses: no login starts for it', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    r.clock.t += 11 * 60_000
    await r.driver.tick()
    expect(r.driver.expiry.threads()).toEqual([])
    expect(r.spawned).toEqual([])
  })

  it('a report inside the window still starts its login', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    r.driver.expiry.report('t1')
    r.clock.t += 5 * 60_000
    await r.driver.tick()
    await until(() => r.driver.link() !== null)
    expect(r.spawned).toEqual(['login'])
    r.driver.cancel()
    await drive(r.driver.settled())
  })
})

describe('the owner line is for what can follow it', () => {
  it('a card can follow: the card line, once for all sessions', () => {
    const r = rig({ runtime: 'sdk', probe: { v: true } })
    expect(r.driver.expired('t1')).toBe('card')
    expect(r.driver.expired('t2')).toBeNull()
  })

  it('no phone can take a code: the computer line instead', () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, startLogins: false })
    expect(r.driver.expired('t1')).toBe('computer')
  })

  it('a sign-in that has just been tried and still did not clear it: the computer line (backoff)', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: false } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await finishLogin(r)
    r.probeSays(true)
    r.exitLogin(0)
    await drive(r.driver.settled())
    r.clock.t += 3 * 60_000
    expect(r.driver.expired('t2')).toBe('computer')
    expect(r.driver.expired('t3')).toBeNull()
  })

  it('the two lines say what they promise', () => {
    expect(SIGNED_OUT_LINE).toStartWith('Claude could not authenticate.')
    expect(SIGNED_OUT_LINE).toContain('card')
    expect(SIGN_IN_ON_COMPUTER_LINE).toContain('claude auth login')
    const said: string[] = []
    watchAuthExpiry(
      () => 'computer',
      (_t, text) => void said.push(text),
    )('trip', { type: 'assistant', error: 'authentication_failed' })
    expect(said).toEqual([SIGN_IN_ON_COMPUTER_LINE])
  })
})

describe('the SDK thread message hook', () => {
  const expired = { type: 'assistant', error: 'authentication_failed' }

  it('reports the thread and says the line it is given', () => {
    const said: Array<[string, string]> = []
    const seen: string[] = []
    watchAuthExpiry(
      (t) => {
        seen.push(t)
        return 'card'
      },
      (t, text) => void said.push([t, text]),
    )('trip', expired)
    expect(seen).toEqual(['trip'])
    expect(said).toEqual([['trip', SIGNED_OUT_LINE]])
  })

  it('reports but says nothing when another session already raised the card', () => {
    const said: string[] = []
    const seen: string[] = []
    watchAuthExpiry(
      (t) => {
        seen.push(t)
        return null
      },
      (_t, text) => void said.push(text),
    )('trip', expired)
    expect(seen).toEqual(['trip'])
    expect(said).toEqual([])
  })

  it('ignores every other message, and a result with the same error word', () => {
    const seen: string[] = []
    const h = watchAuthExpiry(
      (t) => {
        seen.push(t)
        return 'card'
      },
      () => {},
    )
    h('trip', { type: 'assistant' })
    h('trip', { type: 'result', error: 'authentication_failed' })
    h('trip', { type: 'assistant', error: 'rate_limit' })
    expect(seen).toEqual([])
  })

  it('a failing report never throws into the stream', () => {
    const h = watchAuthExpiry(
      () => {
        throw new Error('x')
      },
      () => {},
    )
    expect(() => h('trip', expired)).not.toThrow()
  })
})

describe('the Mac keychain reader', () => {
  const fake = (code: number, stdout: string) => {
    const argvs: string[][] = []
    const run = async (file: string, args: string[]) => {
      argvs.push([file, ...args])
      return { code, stdout }
    }
    return { run, argvs }
  }

  it('reads the item date from stdout, by absolute path, and never asks for the secret', async () => {
    const f = fake(0, 'attributes:\n    "mdat"<timedate>="20261205113313Z"\n')
    expect(await keychainStamp(f.run)).toBe('20261205113313Z')
    expect(f.argvs[0]?.[0]).toBe('/usr/bin/security')
    expect(f.argvs[0]).toContain(KEYCHAIN_SERVICE)
    for (const a of f.argvs[0] ?? []) expect(['-g', '-w']).not.toContain(a)
  })

  it('a missing item, a failing command or no date in the output is null (the exit code is then the proof)', async () => {
    expect(await keychainStamp(fake(44, '').run)).toBeNull()
    expect(await keychainStamp(fake(0, 'no date here').run)).toBeNull()
    expect(
      await keychainStamp(async () => {
        throw new Error('timed out')
      }),
    ).toBeNull()
  })
})
