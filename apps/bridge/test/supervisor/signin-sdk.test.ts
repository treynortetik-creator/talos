// Sign-in on the SDK runtime: one card for all signed-out sessions, gone once the login itself has ended well. Every dependency is a fake.
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SIGNIN_FILES } from '@talos-app/protocol'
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
  probe: { v: boolean | null }
  limitMs?: number
  accountUnread?: boolean
  /** Replaces the credentials stamp (the Mac's keychain reader, or none). */
  tokenStamp?: () => string | null | Promise<string | null>
}

function rig(o: Opts) {
  const home = tmp()
  const calls: string[] = []
  const spawned: string[] = []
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
  const driver = signInDriverFor({
    home,
    env: () => ({ HOME: '/nohome/alex', PATH: '/usr/bin' }),
    // Never a real binary: a host with Claude Code installed would answer the status probe (signed in) and change the test.
    claude: () => join(home, 'no-claude-here'),
    main: {
      signedOut: () => false,
      status: () => ({ phase: 'running', accountUnread: o.accountUnread }) as never,
      stop: async () => void calls.push('main:stop'),
      start: async () => void calls.push('main:start'),
    },
    stoppedFlag: join(home, 'stopped'),
    runtime: () => 'sdk',
    login: () => {
      spawned.push('login')
      return pty
    },
    probe: async () => o.probe.v,
    threads: () => [],
    workers: {
      entry: () => undefined,
      restart: async (id) => {
        calls.push(`thread:${id}`)
      },
    },
    audit: () => {},
    startLogins: () => true,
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
  it.each([false, true])(
    'two signed-out probes 15 seconds apart start a login and the card carries the link; it starts only a Main that could not read the account (%p)',
    async (accountUnread) => {
      const r = rig({ probe: { v: false }, accountUnread })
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
      expect(r.mainRestarted()).toBe(accountUnread)
      expect(r.calls.filter((c) => c.startsWith('thread:'))).toEqual([])
    },
  )
})

describe('authentication_failed in a turn is the truth', () => {
  it('exits 0 but the probe says signed out (or cannot say): not done', async () => {
    for (const says of [false, null] as const) {
      const r = rig({ probe: { v: says } })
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

  it('retries an HTTP-rejected code even when another process changes the credentials', async () => {
    const r = rig({ probe: { v: true } })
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

  it('R3-3: still alive, but new credentials after the code and the probe says signed in: accepted, and the login is ended', async () => {
    const r = rig({ probe: { v: true } })
    r.driver.expiry.report('t1')
    await r.driver.tick()
    await finishLogin(r)
    r.writeToken()
    await drive(r.driver.settled())
    expect(r.killed.n).toBeGreaterThan(0)
    expect(r.calls).toContain('thread:t1')
  })

  it('no readable stamp (a Mac item that is missing): exit 0 with a code typed is the proof; exit 1 is not', async () => {
    const good = rig({ probe: { v: true }, tokenStamp: () => null })
    good.driver.expiry.report('t1')
    await good.driver.tick()
    await finishLogin(good)
    good.exitLogin(0, false)
    await drive(good.driver.settled())
    expect(good.calls).toContain('thread:t1')
    const bad = rig({ probe: { v: true }, tokenStamp: () => null })
    bad.driver.expiry.report('t1')
    await bad.driver.tick()
    await finishLogin(bad)
    bad.exitLogin(1, false)
    await elapse(900)
    expect(bad.driver.state().phase).not.toBe('signed_in')
    bad.driver.cancel()
    await drive(bad.driver.settled())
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
    const r = rig({ limitMs: 1500, ...o })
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
  const restarted = (r: ReturnType<typeof rig>) => r.calls.filter((c) => c.startsWith('thread:')).sort()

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

  it('Main stopped by the owner meanwhile brings no card and is not started', async () => {
    const r = rig({ probe: { v: true }, limitMs: 1500 })
    expect(r.driver.expired()).toBe('card')
    await drive(r.driver.tick())
    await ignored(r)
    writeFileSync(join(r.home, 'stopped'), '')
    await minutes(r, 60)
    expect(r.spawned).toHaveLength(1)
    expect(r.mainRestarted()).toBe(false)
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
})
