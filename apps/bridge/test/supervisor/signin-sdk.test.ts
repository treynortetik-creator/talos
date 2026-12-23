// Sign-in on the SDK runtime: "signed out?" comes from the no-call account probe (never a terminal screen), a session whose sign-in
// ran out raises ONE card for all of them, and the card clears once the login itself has ended well. Every dependency is a fake: no
// real `claude auth login`, no model call, no tmux pane.
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SIGNIN_FILES } from '@talos-app/protocol'
import { SIGNED_OUT_LINE, watchAuthExpiry } from '../../src/sdk-thread/auth-expiry.ts'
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
  startLogins?: boolean | (() => boolean)
  limitMs?: number
  /** Replaces the credentials stamp (the Mac's keychain reader, or none). */
  tokenStamp?: () => string | null | Promise<string | null>
  /** Runs inside the first thread restart (a report that arrives during the restarts). */
  duringRestart?: () => void
  /** Thread restarts answer busy (the thread is in a turn). */
  busy?: boolean
  /** Threads the owner has closed. */
  closed?: { has: (id: string) => boolean }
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
        return o.busy ? 'busy' : undefined
      },
      ...(o.closed ? { closed: (id: string) => o.closed?.has(id) === true } : {}),
    },
    audit: (e) => void calls.push(`audit:${e}`),
    startLogins: () => (typeof o.startLogins === 'function' ? o.startLogins() : (o.startLogins ?? true)),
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
    home,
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
      token = 'written elsewhere'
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
      const run = async () => ({
        code: 0,
        stdout: `keychain: x\n    "mdat"<timedate>=0x${Buffer.from(`${mdat}\0`).toString('hex').toUpperCase()}  "${mdat}\\000"\n`,
      })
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
})

describe('a card nobody took keeps its promise (#2297)', () => {
  /** The login that waits now runs out untaken, and the driver sees it. */
  async function ignored(r: ReturnType<typeof rig>) {
    await until(() => r.driver.state().phase === 'failed')
    await drive(r.driver.settled())
    r.clock.t += 15 * 60_000 // the login's own 15 minutes
    await drive(r.driver.tick())
  }
  /** One look a minute, for so long; a login that starts is left to run out. */
  async function minutes(r: ReturnType<typeof rig>, n: number) {
    for (let i = 0; i < n; i++) {
      const before = r.spawned.length
      await drive(r.driver.tick())
      if (r.spawned.length > before) await ignored(r)
      r.clock.t += 60_000
    }
  }
  /** The first card, offered for `ids`, that nobody takes. */
  async function firstIgnored(o: Partial<Opts> & Pick<Opts, 'probe'>, ids = ['trip']) {
    const r = rig({ runtime: 'sdk', limitMs: 1500, ...o })
    ids.forEach((id, i) => void expect(r.driver.expired(id)).toBe(i === 0 ? 'card' : null))
    await drive(r.driver.tick())
    await until(() => r.driver.link() !== null)
    await ignored(r)
    return r
  }
  async function takeIt(r: ReturnType<typeof rig>) {
    await finishLogin(r)
    r.probeSays(true)
    r.exitLogin(0)
    await drive(r.driver.settled())
    expect(r.driver.state().phase).toBe('signed_in')
  }
  /** Looks once a minute until the next login starts. */
  async function nextCard(r: ReturnType<typeof rig>) {
    const before = r.spawned.length
    for (let i = 0; i < 30 && r.spawned.length === before; i++) {
      await drive(r.driver.tick())
      if (r.spawned.length === before) r.clock.t += 60_000
    }
    expect(r.spawned.length).toBe(before + 1)
  }
  const restarted = (r: ReturnType<typeof rig>) => r.calls.filter((c) => c.startsWith('thread:')).sort()

  for (const v of [true, false, null]) {
    it(`the probe says ${v}: another card comes, and taking it starts the thread that asked`, async () => {
      const r = await firstIgnored({ probe: { v } })
      await nextCard(r)
      expect(r.driver.waiting()?.thread).toBe('trip')
      await takeIt(r)
      expect(restarted(r)).toEqual(['thread:trip'])
    })
  }

  it('Main is started too when the second card is taken', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, limitMs: 1500 })
    expect(r.driver.expired()).toBe('card')
    await drive(r.driver.tick())
    await ignored(r)
    await nextCard(r)
    await takeIt(r)
    expect(r.mainRestarted()).toBe(true)
    expect(restarted(r)).toEqual([])
  })

  it('all night: three cards in all, at least ten minutes between them, and no more', async () => {
    for (const v of [true, false]) {
      const r = await firstIgnored({ probe: { v }, limitMs: 100 })
      await minutes(r, 9)
      expect(r.spawned).toHaveLength(1)
      await minutes(r, 7 * 60)
      expect(r.spawned).toHaveLength(3)
      expect(r.calls.filter((c) => c === 'audit:signin_tries_used_up')).toHaveLength(1)
    }
  })

  it('after the three tries, the card the owner brings back in the morning also starts the thread of the night', async () => {
    const r = await firstIgnored({ probe: { v: true } })
    await minutes(r, 7 * 60)
    expect(r.spawned).toHaveLength(3)
    writeFileSync(
      join(r.home, SIGNIN_FILES.app),
      JSON.stringify({ v: 1, at: new Date(r.clock.t).toISOString(), owner_at: new Date(r.clock.t).toISOString() }),
    )
    await minutes(r, 5)
    expect(r.spawned).toHaveLength(3) // the owner being there is no reason by itself: something has to need the sign-in
    expect(r.driver.expired('other')).toBe('card')
    await drive(r.driver.tick())
    await takeIt(r)
    expect(restarted(r)).toEqual(['thread:other', 'thread:trip'])
  })

  describe('a session fails once the three cards are used up, before the owner is noted', () => {
    /** The night is over: three cards ran out. */
    async function usedUp(o: Partial<Opts> = {}) {
      const r = await firstIgnored({ probe: { v: true }, ...o })
      await minutes(r, 7 * 60)
      expect(r.spawned).toHaveLength(3)
      return r
    }
    const noted = (r: ReturnType<typeof rig>) => {
      const at = new Date(r.clock.t).toISOString()
      writeFileSync(join(r.home, SIGNIN_FILES.app), JSON.stringify({ v: 1, at, owner_at: at }))
    }

    it('the line says a card may follow, and taking that card starts everyone who waits', async () => {
      const r = await usedUp()
      expect(r.driver.expired('other')).toBe('card_once_heard')
      await drive(r.driver.tick())
      expect(r.spawned).toHaveLength(3) // nobody has been heard from yet
      noted(r)
      await drive(r.driver.tick())
      expect(r.spawned).toHaveLength(4)
      await takeIt(r)
      expect(restarted(r)).toEqual(['thread:other', 'thread:trip'])
    })

    it('the owner is never heard from: no card, however often a session fails', async () => {
      const r = await usedUp()
      for (let i = 0; i < 12; i++) {
        r.driver.expired('other')
        await minutes(r, 15)
      }
      expect(r.spawned).toHaveLength(3)
    })

    it('somebody signs in on the computer before the owner is noted: no card and no restart', async () => {
      const r = await usedUp()
      r.driver.expired('other')
      await minutes(r, 1)
      r.writeToken()
      r.clock.t += 5_000
      noted(r)
      await minutes(r, 30)
      expect(r.spawned).toHaveLength(3)
      expect(r.calls.filter((c) => c === 'audit:signin_done_on_computer')).toHaveLength(1)
      expect(restarted(r)).toEqual([])
    })

    it('the thread is closed before the owner is noted: no card', async () => {
      const closed = new Set<string>()
      const r = await usedUp({ closed })
      r.driver.expired('other')
      closed.add('other').add('trip')
      noted(r)
      await minutes(r, 5)
      expect(r.spawned).toHaveLength(3)
    })

    it('no phone can take a code: the computer line, and nothing is kept', async () => {
      let app = true
      const r = await usedUp({ startLogins: () => app })
      app = false
      expect(r.driver.expired('other')).toBe('computer')
      expect(r.driver.expiry.threads()).toEqual([])
      app = true
      noted(r)
      await minutes(r, 5)
      expect(r.spawned).toHaveLength(3)
    })
  })

  it('a thread closed meanwhile brings no card and is not started', async () => {
    const closed = new Set<string>()
    const r = await firstIgnored({ probe: { v: true }, closed })
    closed.add('trip')
    await minutes(r, 60)
    expect(r.spawned).toHaveLength(1)
    // opened again: the old report is gone
    closed.clear()
    await minutes(r, 60)
    expect(r.spawned).toHaveLength(1)
  })

  it('a sign-in on the computer is seen (new credentials): no second card and no restart', async () => {
    const r = await firstIgnored({ probe: { v: true } })
    r.writeToken()
    await minutes(r, 60)
    expect(r.spawned).toHaveLength(1)
    expect(restarted(r)).toEqual([])
    expect(r.calls).toContain('audit:signin_done_on_computer')
  })

  it('credentials that changed while the account still says signed out are no sign-in: the card comes', async () => {
    const r = await firstIgnored({ probe: { v: false } })
    r.writeToken()
    await nextCard(r)
    r.driver.cancel()
    await drive(r.driver.settled())
  })

  it('a thread that fails between two cards is told a card follows, and is started with the first', async () => {
    const r = await firstIgnored({ probe: { v: true } })
    expect(r.driver.expired('late')).toBe('card')
    await nextCard(r)
    await takeIt(r)
    expect(restarted(r)).toEqual(['thread:late', 'thread:trip'])
  })

  // A session that has just failed outweighs every sign that somebody signed in on the computer.
  for (const says of [true, false, null]) {
    for (const stamp of ['changed', 'unreadable'] as const) {
      it(`a second thread fails while the credentials are ${stamp} and the account says ${says}: both are started`, async () => {
        // at once: its report has lapsed when the next card is due; five minutes later: it has not
        for (const wait of [0, 5]) {
          const r = await firstIgnored({
            probe: { v: false },
            ...(stamp === 'unreadable' ? { tokenStamp: () => null } : {}),
          })
          if (stamp === 'changed') r.writeToken()
          r.probeSays(says)
          r.clock.t += wait * 60_000
          expect(r.driver.expired('late')).toBe('card')
          await nextCard(r)
          expect(r.calls).not.toContain('audit:signin_done_on_computer')
          await takeIt(r)
          expect(restarted(r)).toEqual(['thread:late', 'thread:trip'])
        }
      })
    }
  }

  /** The owner types a code, the login ends well, but the account cannot say so before the login's time is up. */
  async function typedButUnknown(o: Partial<Opts> & Pick<Opts, 'probe'>, main = false) {
    const r = rig({ runtime: 'sdk', limitMs: 1500, ...o })
    expect(main ? r.driver.expired() : r.driver.expired('trip')).toBe('card')
    await drive(r.driver.tick())
    await finishLogin(r)
    r.probeSays(null)
    r.exitLogin(0)
    await ignored(r)
    return r
  }

  it('a code the owner typed is their sign-in once the account can say so: the thread starts, and no card follows', async () => {
    for (const o of [{ probe: { v: true } }, { probe: { v: false }, tokenStamp: () => null }]) {
      const r = await typedButUnknown(o)
      const logins = r.spawned.length
      expect(restarted(r)).toEqual([])
      r.probeSays(true)
      await minutes(r, 60)
      expect(restarted(r)).toEqual(['thread:trip'])
      expect(r.spawned).toHaveLength(logins)
      expect(r.calls).not.toContain('audit:signin_done_on_computer')
      expect(r.driver.state().phase).toBe('signed_in')
    }
  })

  it('a code was typed but the account never says signed in: another card comes', async () => {
    for (const says of [false, null]) {
      const r = await typedButUnknown({ probe: { v: true } })
      r.probeSays(says)
      expect(restarted(r)).toEqual([])
      await nextCard(r)
      expect(r.driver.waiting()?.thread).toBe('trip')
      r.driver.cancel()
      await drive(r.driver.settled())
    }
  })

  const seenOnComputer = (r: ReturnType<typeof rig>) =>
    r.calls.filter((c) => c === 'audit:signin_done_on_computer').length

  it('Main stopped by the owner meanwhile brings no card and is not started', async () => {
    const r = rig({ runtime: 'sdk', probe: { v: true }, limitMs: 1500 })
    expect(r.driver.expired()).toBe('card')
    await drive(r.driver.tick())
    await ignored(r)
    writeFileSync(join(r.home, 'stopped'), '')
    await minutes(r, 60)
    expect(r.spawned).toHaveLength(1)
    expect(r.mainRestarted()).toBe(false)
  })

  for (const [was, is] of [
    ['old', ''],
    ['old', null],
    [null, 'new'],
  ] as const) {
    it(`credentials that go from ${JSON.stringify(was)} to ${JSON.stringify(is)} are no sign-in: the card comes`, async () => {
      let token: string | null = was
      const r = await firstIgnored({ probe: { v: true }, tokenStamp: () => token })
      token = is
      await nextCard(r)
      expect(seenOnComputer(r)).toBe(0)
      r.driver.cancel()
      await drive(r.driver.settled())
    })
  }
})

describe('nothing starts once Talos has begun to quit (#2297)', () => {
  /** A promise that is held until `open`. */
  function held() {
    let open = () => {}
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    return { gate, open: () => open() }
  }

  it('the quit comes while a sign-in is being looked for: no thread is started', async () => {
    const probe: Opts['probe'] = { v: true }
    const r = rig({ runtime: 'sdk', probe, limitMs: 1500 })
    r.driver.expired('trip')
    await drive(r.driver.tick())
    await finishLogin(r)
    r.probeSays(null)
    r.exitLogin(0)
    await until(() => r.driver.state().phase === 'failed')
    await drive(r.driver.settled())
    r.clock.t += 15 * 60_000
    const h = held()
    probe.gate = h.gate
    probe.v = true
    const asked = r.probes.n
    const look = r.driver.tick()
    await until(() => r.probes.n > asked)
    r.driver.cancel()
    h.open()
    await drive(look)
    expect(r.calls.filter((c) => c.startsWith('thread:'))).toEqual([])
  })

  it('the quit comes during the restarts: the threads that are left are not started', async () => {
    let quit = () => {}
    const r = rig({ runtime: 'sdk', probe: { v: true }, duringRestart: () => quit() })
    quit = () => r.driver.cancel()
    for (const id of ['one', 'two', 'three']) r.driver.expired(id)
    await drive(r.driver.tick())
    await finishLogin(r)
    r.exitLogin(0)
    await drive(r.driver.settled())
    expect(r.calls.filter((c) => c.startsWith('thread:'))).toEqual(['thread:one'])
  })
})

describe('the owner line is for what can follow it', () => {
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
    const f = fake(0, 'attributes:\n    "mdat"<timedate>=0x32303236313230353131333331335A00  "20261205113313Z\\000"\n')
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
