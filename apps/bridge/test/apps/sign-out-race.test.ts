// The bridge refreshes tokens in one process while `apps logout` and `apps login` run in another, on a Keychain with no locks.
// Every order in which their single Keychain steps can interleave is played: a refresh never undoes a sign-out (#2283) and never
// replaces a newer sign-in.
import { describe, expect, it } from 'bun:test'
import { TalosOAuthProvider } from '../../src/apps/direct-oauth.ts'
import { KeychainError, type KeychainRunner, ServerSecrets } from '../../src/apps/keychain.ts'
import { MemoryKeychain } from './helpers.ts'

const ID = 'a'.repeat(16)
const tokens = (name: string) => ({
  access_token: `fake-${name}`,
  token_type: 'Bearer',
  refresh_token: `fake-r-${name}`,
})
const CLIENT = { client_id: 'c1' }

/** Two processes on one Keychain: each step waits until the schedule gives its process the turn. */
class Turns {
  private waiting = new Map<string, () => void>()
  private ended = new Set<string>()
  runner(kc: KeychainRunner, who: string): KeychainRunner {
    const turn = () => new Promise<void>((go) => this.waiting.set(who, go))
    return {
      read: (a) => turn().then(() => kc.read(a)),
      write: (a, v) => turn().then(() => kc.write(a, v)),
      delete: (a) => turn().then(() => kc.delete(a)),
    }
  }
  /** Runs both; bit i of `order` picks who makes step i. Returns the number of steps taken. */
  async play(order: number, both: Record<'a' | 'b', () => Promise<unknown>>): Promise<number> {
    const runs = (['a', 'b'] as const).map((who) =>
      both[who]()
        .catch(() => {})
        .finally(() => this.ended.add(who)),
    )
    let steps = 0
    for (;;) {
      // everyone still running is at its next step before one is chosen
      for (let i = 0; i < 50; i++) await Promise.resolve()
      if (this.ended.size === 2) break
      const want = (order >> steps) & 1 ? 'a' : 'b'
      const who = this.waiting.has(want) ? want : want === 'a' ? 'b' : 'a'
      const go = this.waiting.get(who)
      if (!go) throw new Error('nobody is waiting')
      this.waiting.delete(who)
      go()
      steps++
    }
    await Promise.all(runs)
    return steps
  }
}

/** `kc` with steps `from` to `from + count - 1` failing. `landed`: a failing write is stored all the same. */
function failing(kc: KeychainRunner, from: number, count: number, landed: boolean): KeychainRunner {
  let step = 0
  const fails = () => {
    const at = step++
    return at >= from && at < from + count
  }
  const locked = () => new KeychainError('locked', 'unavailable')
  return {
    read: async (a) => {
      if (fails()) throw locked()
      return kc.read(a)
    },
    write: async (a, v) => {
      const fail = fails()
      if (!fail || landed) await kc.write(a, v)
      if (fail) throw locked()
    },
    delete: async (a) => {
      if (fails()) throw locked()
      await kc.delete(a)
    },
  }
}

/** `act` in the terminal against a refresh in the bridge, in every order. `refreshedBefore`: an earlier refresh is stored. */
async function everyOrder(
  act: (s: ServerSecrets) => Promise<unknown>,
  check: (kc: MemoryKeychain, order: string, bridge: ServerSecrets) => Promise<void>,
  /** The bridge's Keychain step (0 is its first) that fails, and whether a write is stored all the same. */
  fault?: { step: number; landed: boolean },
) {
  for (const refreshedBefore of [false, true]) {
    let longest = 1
    for (let order = 0; order < 2 ** longest; order++) {
      const kc = new MemoryKeychain()
      const plain = new ServerSecrets(kc)
      await plain.saveConfig(ID, { type: 'http', url: 'https://mcp.example.com/mcp' })
      await plain.saveOauth(ID, { tokens: tokens('old'), client_info: CLIENT })
      const turns = new Turns()
      let open = true // the provider reads what is stored before the race starts
      const gated = turns.runner(fault ? failing(kc, fault.step, 1, fault.landed) : kc, 'b')
      const bridge = new ServerSecrets({
        read: (a) => (open ? kc.read(a) : gated.read(a)),
        write: (a, v) => (open ? kc.write(a, v) : gated.write(a, v)),
        delete: (a) => (open ? kc.delete(a) : gated.delete(a)),
      })
      const provider = new TalosOAuthProvider(bridge, ID, 'http://127.0.0.1/callback')
      if (refreshedBefore) await provider.saveTokens(tokens('earlier'))
      await provider.tokens()
      open = false
      const steps = await turns.play(order, {
        a: () => act(new ServerSecrets(turns.runner(kc, 'a'))),
        b: () => provider.saveTokens(tokens('late')),
      })
      longest = Math.max(longest, steps)
      open = true
      await check(kc, `${refreshedBefore ? 'refreshed before, ' : ''}order ${order.toString(2)}`, bridge)
    }
    expect(longest).toBeGreaterThan(fault ? 2 : 5)
  }
}

describe('a token refresh against the owner, every order of their Keychain steps', () => {
  it('sign-out: nothing of the sign-in is left', async () => {
    await everyOrder(
      (s) => s.logout(ID),
      async (kc, order) => expect([order, [...kc.items.keys()]]).toEqual([order, []]),
    )
  })
  it('a new sign-in over the old one: the new one is what is stored, and nothing of the late refresh', async () => {
    const fresh = { tokens: tokens('new'), client_info: CLIENT }
    await everyOrder(
      (s) => s.saveOauth(ID, fresh),
      async (kc, order) => {
        expect([order, await new ServerSecrets(kc).loadOauth(ID)]).toEqual([order, fresh])
        expect([order, [...kc.items.keys()].sort()]).toEqual([order, [`${ID}/config`, `${ID}/oauth`]])
      },
    )
  })
})

describe('the same races while one Keychain step of the bridge fails', () => {
  const faults = [0, 1, 2, 3].flatMap((step) => [false, true].map((landed) => ({ step, landed })))
  it('sign-out: the sign-in is gone for everyone, the bridge that holds the late tokens included', async () => {
    for (const fault of faults)
      await everyOrder(
        (s) => s.logout(ID),
        async (kc, order, bridge) => {
          const at = `${JSON.stringify(fault)} ${order}`
          expect([at, await bridge.loadOauth(ID), await new ServerSecrets(kc).loadOauth(ID)]).toEqual([
            at,
            undefined,
            undefined,
          ])
          expect([at, kc.items.has(`${ID}/oauth`)]).toEqual([at, false])
        },
        fault,
      )
  })
  it('a new sign-in: everyone gets the new one', async () => {
    const fresh = { tokens: tokens('new'), client_info: CLIENT }
    for (const fault of faults)
      await everyOrder(
        (s) => s.saveOauth(ID, fresh),
        async (kc, order, bridge) => {
          const at = `${JSON.stringify(fault)} ${order}`
          expect([at, await bridge.loadOauth(ID), await new ServerSecrets(kc).loadOauth(ID)]).toEqual([
            at,
            fresh,
            fresh,
          ])
        },
        fault,
      )
  })
})

describe('what a late refresh gets', () => {
  const start = async () => {
    const kc = new MemoryKeychain()
    const secrets = new ServerSecrets(kc)
    await secrets.saveOauth(ID, { tokens: tokens('old'), client_info: CLIENT })
    const provider = new TalosOAuthProvider(secrets, ID, 'http://127.0.0.1/callback')
    await provider.tokens()
    return { kc, secrets, provider, owner: new ServerSecrets(kc) }
  }
  it('signed out, then signed in as someone else: refused, and the refused token is never handed out', async () => {
    const { kc, secrets, provider, owner } = await start()
    await owner.logout(ID)
    await owner.saveOauth(ID, { tokens: tokens('new') })
    await expect(provider.saveTokens(tokens('late'))).rejects.toThrow('signed out')
    await expect(provider.saveClientInformation({ client_id: 'late' })).rejects.toThrow('signed out')
    expect(await secrets.loadOauth(ID)).toEqual({ tokens: tokens('new') })
    expect(kc.log.some((l) => l.op === 'write' && l.account === `${ID}/refresh`)).toBe(false) // not even for a moment
    expect(await provider.tokens()).toEqual(tokens('old'))
    expect(await provider.clientInformation()).toEqual(CLIENT)
  })
  it('still signed in: refresh after refresh is stored and read back by the next provider', async () => {
    const { kc, provider } = await start()
    for (const n of ['one', 'two']) {
      await provider.saveTokens(tokens(n))
      const next = new TalosOAuthProvider(new ServerSecrets(kc), ID, 'http://127.0.0.1/callback')
      expect(await next.tokens()).toEqual(tokens(n))
      expect(await next.clientInformation()).toEqual(CLIENT)
    }
  })
  it('a leftover refresh of an old sign-in is never handed out under a newer one', async () => {
    const { kc, secrets, provider, owner } = await start()
    await provider.saveTokens(tokens('late'))
    const left = kc.items.get(`${ID}/refresh`) as string
    await owner.logout(ID)
    await owner.saveOauth(ID, { tokens: tokens('new') })
    kc.items.set(`${ID}/refresh`, left)
    expect(await secrets.loadOauth(ID)).toEqual({ tokens: tokens('new') })
  })
  it('refresh saves run one at a time: a slow older one never ends up over a newer one', async () => {
    const { kc, secrets } = await start()
    const base = (await secrets.loadSignIn(ID))?.base as string
    const write = kc.write.bind(kc)
    const slow = Promise.withResolvers<void>()
    let first = true
    kc.write = async (account, value) => {
      const wait = first
      first = false
      if (wait) await slow.promise
      await write(account, value)
    }
    const one = secrets.saveRefreshed(ID, base, { tokens: tokens('one') })
    const two = secrets.saveRefreshed(ID, base, { tokens: tokens('two') })
    await new Promise((r) => setTimeout(r, 5))
    slow.resolve()
    expect(await Promise.all([one, two])).toEqual([true, true])
    expect(await secrets.loadOauth(ID)).toEqual({ tokens: tokens('two') })
    expect(await new ServerSecrets(kc).loadOauth(ID)).toEqual({ tokens: tokens('two') })
  })
})

// The server has already retired the old refresh token when the new one is saved: losing the new one signs the owner out.
describe('a Keychain that fails while a refresh is saved does not sign the owner out', () => {
  const start = async (from: number, count: number, landed: boolean) => {
    const kc = new MemoryKeychain()
    await new ServerSecrets(kc).saveOauth(ID, { tokens: tokens('old'), client_info: CLIENT })
    let live: KeychainRunner = kc
    const secrets = new ServerSecrets({
      read: (a) => live.read(a),
      write: (a, v) => live.write(a, v),
      delete: (a) => live.delete(a),
    })
    const provider = new TalosOAuthProvider(secrets, ID, 'http://127.0.0.1/callback')
    await provider.tokens()
    live = failing(kc, from, count, landed)
    const unlock = () => {
      live = kc
    }
    return { kc, secrets, provider, unlock }
  }
  const cases = [0, 1, 2].flatMap((from) =>
    [1, 2, 99].flatMap((count) => [false, true].map((landed) => ({ from, count, landed }))),
  )
  for (const c of cases)
    it(`steps ${c.from} to ${c.from + c.count - 1} fail${c.landed ? ', a write lands all the same' : ''}`, async () => {
      const { kc, secrets, provider, unlock } = await start(c.from, c.count, c.landed)
      await expect(provider.saveTokens(tokens('late'))).rejects.toThrow('locked')
      unlock()
      expect(await provider.tokens()).toEqual(tokens('late')) // the same connection
      const next = new TalosOAuthProvider(secrets, ID, 'http://127.0.0.1/callback')
      expect(await next.tokens()).toEqual(tokens('late')) // the next one
      expect(await next.clientInformation()).toEqual(CLIENT)
      expect(await new ServerSecrets(kc).loadOauth(ID)).toEqual({ tokens: tokens('late'), client_info: CLIENT }) // a restart
    })
  it('while the Keychain cannot say whether the owner is still signed in, no token is handed out', async () => {
    const { provider, secrets } = await start(0, 99, false)
    await expect(provider.saveTokens(tokens('late'))).rejects.toThrow('locked')
    await expect(provider.tokens()).rejects.toThrow('locked')
    await expect(secrets.loadOauth(ID)).rejects.toThrow('locked')
  })
  it('a Keychain that reads but does not write: the kept tokens are used, and stored once it writes again', async () => {
    const { kc, secrets, provider, unlock } = await start(99, 0, false)
    const write = kc.write
    kc.write = async () => {
      throw new KeychainError('locked', 'unavailable')
    }
    await expect(provider.saveTokens(tokens('late'))).rejects.toThrow('locked')
    unlock()
    expect((await secrets.loadOauth(ID))?.tokens).toEqual(tokens('late'))
    expect((await new ServerSecrets(kc).loadOauth(ID))?.tokens).toEqual(tokens('old'))
    kc.write = write
    await secrets.loadOauth(ID)
    expect((await new ServerSecrets(kc).loadOauth(ID))?.tokens).toEqual(tokens('late'))
  })
  it('a sign-out that lands while a load waits for a save: the load gets nothing', async () => {
    for (const stuck of ['first save', 'retry', 'failing retry'] as const) {
      const { kc, secrets, provider, unlock } = await start(0, stuck === 'first save' ? 0 : 1, false)
      const base = (await new ServerSecrets(kc).loadSignIn(ID))?.base as string
      if (stuck !== 'first save') await expect(provider.saveTokens(tokens('late'))).rejects.toThrow('locked')
      unlock()
      const write = kc.write.bind(kc)
      kc.write = async (account, value) => {
        await new ServerSecrets(kc).logout(ID)
        // the look after the write fails too, so only the load itself can notice
        if (stuck === 'failing retry') {
          const read = kc.read.bind(kc)
          kc.read = async () => {
            kc.read = read
            throw new KeychainError('locked', 'unavailable')
          }
          throw new KeychainError('locked', 'unavailable')
        }
        await write(account, value)
      }
      const saving = stuck === 'first save' ? secrets.saveRefreshed(ID, base, { tokens: tokens('late') }) : undefined
      expect([stuck, await secrets.loadOauth(ID)]).toEqual([stuck, undefined])
      if (saving) expect(await saving).toBe(false)
      expect([stuck, [...kc.items.keys()]]).toEqual([stuck, []])
    }
  })
  it('signed out, or signed in as someone else, before the Keychain answers again: the kept tokens are dropped', async () => {
    for (const again of [false, true]) {
      const { kc, secrets, provider, unlock } = await start(0, 99, false)
      await expect(provider.saveTokens(tokens('late'))).rejects.toThrow('locked')
      const owner = new ServerSecrets(kc)
      await owner.logout(ID)
      if (again) await owner.saveOauth(ID, { tokens: tokens('new') })
      unlock()
      // the old connection does not move on to the new account either
      await expect(provider.tokens()).rejects.toThrow('signed out')
      await expect(provider.saveTokens(tokens('later'))).rejects.toThrow('signed out')
      expect(await secrets.loadOauth(ID)).toEqual(again ? { tokens: tokens('new') } : undefined)
      expect([...kc.items.keys()]).toEqual(again ? [`${ID}/oauth`] : [])
    }
  })
})
