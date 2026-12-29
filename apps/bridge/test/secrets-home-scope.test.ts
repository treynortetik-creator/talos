// A keychain-wide store (macOS Keychain, Secret Service) keeps one item per (service, account) for the whole computer. Two Talos
// homes on one account must not share or overwrite each other's peer secrets, and the legacy (un-namespaced) item is moved only by
// the home that can own it. Fixed fake secrets only.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SecretStore } from '@talos-app/protocol'
import { homeScopedService, homeScopedStore } from '../src/secrets/home-scope.ts'
import { macosKeychainStore, type SecretSpawn } from '../src/secrets/store.ts'
import { fakeSecurity } from './fixtures/fake-security.ts'

const SVC = 'com.talos.app.peer'
const ACC = 'peer:work'
const S1 = 'whsec_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const S2 = 'whsec_OTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHE'

/** One in-memory store that two homes share, like the login Keychain. `failDelete` makes a delete of that service throw. */
function sharedKeychain() {
  const data = new Map<string, string>()
  const k = (s: string, a: string) => `${s}\u0000${a}`
  const st = {
    backend: 'macos_keychain',
    strength: 'os_keyring',
    data,
    failDelete: false,
    async get(s: string, a: string) {
      return data.get(k(s, a))
    },
    async set(s: string, a: string, v: string) {
      data.set(k(s, a), v)
    },
    async delete(s: string, a: string) {
      if (st.failDelete) throw new Error('locked')
      data.delete(k(s, a))
    },
  }
  return st as typeof st & SecretStore
}

const made: string[] = []
const dir = (name: string) => {
  const d = join(made[0] as string, name)
  mkdirSync(d, { recursive: true })
  return d
}
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
function setup(withDefault: boolean) {
  made.push(mkdtempSync(join(tmpdir(), 'scope-')))
  const account = dir('acct')
  const def = withDefault ? dir('acct/.config/talos/app') : undefined
  return { account, def, a: dir('home-a'), b: dir('home-b') }
}
const scoped = (kc: SecretStore, home: string, account: string | null, log?: (l: string) => void) =>
  homeScopedStore(kc, home, { kind: 'peer', account, ...(log ? { log } : {}) })

describe('two homes on one keychain-wide store', () => {
  test('peer secrets are separate; removing in B leaves A', async () => {
    const t = setup(false)
    const kc = sharedKeychain()
    const A = scoped(kc, t.a, t.account)
    const B = scoped(kc, t.b, t.account)
    await A.set(SVC, ACC, S1)
    await B.set(SVC, ACC, S2)
    expect(await A.get(SVC, ACC)).toBe(S1)
    expect(await B.get(SVC, ACC)).toBe(S2)
    expect(kc.data.size).toBe(2)
    expect([...kc.data.keys()].every((x) => x.startsWith(`${SVC}.${'x'.repeat(0)}`))).toBe(true)
    await B.delete(SVC, ACC)
    expect(await B.get(SVC, ACC)).toBeUndefined()
    expect(await A.get(SVC, ACC)).toBe(S1)
  })
})

describe('moving a legacy item', () => {
  test('with no default home yet, a non-default home never reads, moves or deletes the legacy item; the default home made later still moves it', async () => {
    const t = setup(false)
    const kc = sharedKeychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    const A = scoped(kc, t.a, t.account)
    expect(await A.get(SVC, ACC)).toBeUndefined()
    await A.delete(SVC, ACC)
    expect(kc.data.get(`${SVC}\u0000${ACC}`)).toBe(S1)
    const def = dir('acct/.config/talos/app') // created afterwards
    expect(await scoped(kc, def, t.account).get(SVC, ACC)).toBe(S1)
    expect(kc.data.has(`${SVC}\u0000${ACC}`)).toBe(false)
  })
  test('a secret that appears just before the write is not overwritten, and the legacy item stays', async () => {
    const t = setup(true)
    const kc = sharedKeychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    const D = scoped(kc, t.def as string, t.account)
    const ns = `${homeScopedService(SVC, t.def as string)}\u0000${ACC}`
    const realGet = kc.get
    let legacyReads = 0
    kc.get = async (s: string, a: string) => {
      const v = await realGet(s, a)
      if (s === SVC && ++legacyReads === 1) kc.data.set(ns, S2) // another process links in between
      return v
    }
    expect(await D.get(SVC, ACC)).toBe(S2)
    expect(kc.data.get(ns)).toBe(S2)
    expect(kc.data.get(`${SVC}\u0000${ACC}`)).toBe(S1)
  })
})

describe('a home that is a symlink swapped mid-call', () => {
  test('pointing it at the default folder during a store read never moves the legacy item into another home', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ks-race-'))
    try {
      const account = join(root, 'acct')
      const def = join(account, '.config', 'talos', 'app')
      mkdirSync(def, { recursive: true })
      const y = join(root, 'y')
      mkdirSync(y)
      const x = join(root, 'x')
      symlinkSync(y, x)
      const data = new Map<string, string>([[`${SVC}\u0000${ACC}`, S1]])
      let first = true
      const inner: SecretStore = {
        backend: 'secret_service',
        strength: 'os_keyring',
        async get(s, a) {
          // the agent flips its home's link to the default folder while the first (subprocess) read is in flight
          if (first) {
            first = false
            unlinkSync(x)
            symlinkSync(def, x)
          }
          return data.get(`${s}\u0000${a}`)
        },
        async set(s, a, v) {
          data.set(`${s}\u0000${a}`, v)
        },
        async delete(s, a) {
          data.delete(`${s}\u0000${a}`)
        },
      } as SecretStore
      const st = homeScopedStore(inner, x, { kind: 'peer', account })
      expect(await st.get(SVC, ACC)).toBeUndefined()
      expect(data.get(`${SVC}\u0000${ACC}`)).toBe(S1) // the legacy item is untouched
      expect(data.has(`${homeScopedService(SVC, y)}\u0000${ACC}`)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// The shipped Mac path: homeScopedStore over macosKeychainStore over a fake `security`. S1 is the legacy secret, S2 the newer one.
describe('a legacy copy overlapping other work on the same item', () => {
  function shared() {
    const t = setup(false)
    const home = t.a
    const items = mkdtempSync(join(made[0] as string, 'items-')) // a new, empty Keychain each time
    const open = (hooks: Parameters<typeof fakeSecurity>[1] = {}, onCopy?: () => void) =>
      homeScopedStore(macosKeychainStore(fakeSecurity(items, hooks)), home, {
        kind: 'peer',
        account: t.account,
        copyLegacyFor: () => true,
        ...(onCopy ? { onCopy } : {}),
      })
    const raw = macosKeychainStore(fakeSecurity(items))
    return { account: t.account, home, items, open, raw, ns: homeScopedService(SVC, home) }
  }

  test('a mark that fails takes back the copy, never a secret set since', async () => {
    const s = shared()
    await s.raw.set(SVC, ACC, S1)
    const fail = () => {
      throw new Error('disk full')
    }
    await expect(s.open({}, fail).get(SVC, ACC)).rejects.toThrow('disk full')
    expect(await s.raw.get(s.ns, ACC)).toBeUndefined()
    // the same failure, with a newer secret set after the read-back (the fourth command) and before the mark
    let seen = 0
    const raced = s.open({ after: () => (++seen === 4 ? s.open().set(SVC, ACC, S2) : undefined) }, fail)
    expect(await raced.get(SVC, ACC)).toBe(S2)
    expect(await s.raw.get(s.ns, ACC)).toBe(S2)
  })
})

// #2162: an old secret must not come back, and a copy must not stay without its mark. Over the same fake `security`.
describe('an old secret does not come back', () => {
  function shared(kind: 'default' | 'other') {
    const t = setup(kind === 'default')
    const home = kind === 'default' ? (t.def as string) : t.a
    const items = mkdtempSync(join(made[0] as string, 'items-'))
    const raw = macosKeychainStore(fakeSecurity(items))
    const peer = { listed: true as boolean | undefined, marks: 0, markFails: false }
    const open = (spawn: SecretSpawn = fakeSecurity(items), asked?: () => void) =>
      homeScopedStore(macosKeychainStore(spawn), home, {
        kind: 'peer',
        account: t.account,
        copyLegacyFor: () => {
          asked?.()
          return peer.listed
        },
        onCopy: () => {
          if (peer.markFails) throw new Error('disk full')
          peer.marks++
        },
      })
    return { items, raw, peer, open, ns: homeScopedService(SVC, home) }
  }
  /** The fake tool, answering like a locked Keychain (exit 36) for the commands `when` picks; n counts from 1. */
  const refusing = (
    items: string,
    when: (argv: string[], stdin: string | undefined, n: number) => boolean,
  ): SecretSpawn =>
    (
      (n) => async (argv, stdin) =>
        when(argv, stdin, ++n) ? { code: 36, stdout: '', stderr: '' } : fakeSecurity(items)(argv, stdin)
    )(0)

  test('a peer removed by another process at any point of a copy: no copy stays', async () => {
    for (const when of ['before', 'after'] as const) {
      let n = 0
      for (; ; n++) {
        const s = shared('other')
        await s.raw.set(SVC, ACC, S1)
        let seen = 0
        let hit = false
        const step = async () => {
          if (seen++ !== n) return
          hit = true
          s.peer.listed = false
          await s.raw.delete(s.ns, ACC)
        }
        // a copy removed between its write and its read-back fails the read, as before
        await s
          .open(fakeSecurity(s.items, { [when]: step }))
          .get(SVC, ACC)
          .catch((e) => expect(e).toMatchObject({ code: 'unavailable' }))
        if (!hit) break
        expect([when, n, await s.raw.get(s.ns, ACC)]).toEqual([when, n, undefined])
        expect([when, n, await s.raw.get(SVC, ACC)]).toEqual([when, n, S1])
      }
      expect(n).toBeGreaterThanOrEqual(4)
    }
  })

  test('a delete whose legacy half fails does not bring the old secret back', async () => {
    const s = shared('default')
    await s.raw.set(SVC, ACC, S1)
    await s.raw.set(s.ns, ACC, S2)
    const half = s.open(refusing(s.items, (_a, stdin) => stdin === `delete-generic-password -s ${SVC} -a ${ACC}\n`))
    await expect(half.delete(SVC, ACC)).rejects.toMatchObject({ code: 'unavailable' })
    expect(await s.open().get(SVC, ACC)).not.toBe(S1)
    await s.open().delete(SVC, ACC) // tried again, it removes both
    expect(await s.open().get(SVC, ACC)).toBeUndefined()
    expect(await s.raw.get(SVC, ACC)).toBeUndefined()
  })

  test('a config that cannot be read before the copy: nothing is copied', async () => {
    const s = shared('other')
    await s.raw.set(SVC, ACC, S1)
    s.peer.listed = undefined
    expect(await s.open().get(SVC, ACC)).toBeUndefined()
    expect(await s.raw.get(s.ns, ACC)).toBeUndefined()
    expect(await s.raw.get(SVC, ACC)).toBe(S1)
  })
})
