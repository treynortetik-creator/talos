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
import { type FakeCommand, fakeSecurity } from './fixtures/fake-security.ts'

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
  test('a home that is not there is refused, not hashed', async () => {
    const t = setup(false)
    const A = scoped(sharedKeychain(), join(t.a, 'gone'), t.account)
    await expect(A.set(SVC, ACC, S1)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(A.get(SVC, ACC)).rejects.toMatchObject({ code: 'unavailable' })
  })
})

describe('moving a legacy item', () => {
  test('the default home moves it: write, verify, delete; one log line without the secret', async () => {
    const t = setup(true)
    const kc = sharedKeychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    const lines: string[] = []
    const D = scoped(kc, t.def as string, t.account, (l) => lines.push(l))
    expect(await D.get(SVC, ACC)).toBe(S1)
    expect(kc.data.has(`${SVC}\u0000${ACC}`)).toBe(false)
    expect(kc.data.size).toBe(1)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('peer')
    expect(lines[0]).toContain('"work"')
    expect(lines.join('\n')).not.toContain(S1)
    expect(await D.get(SVC, ACC)).toBe(S1) // now from its own item: no second line
    expect(lines).toHaveLength(1)
  })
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
  test('no account home known: nothing is moved', async () => {
    const t = setup(true)
    const kc = sharedKeychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    expect(await scoped(kc, t.def as string, null).get(SVC, ACC)).toBeUndefined()
    expect(kc.data.size).toBe(1)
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
  test('both homes exist: the non-default home never sees or touches the default home legacy secret', async () => {
    const t = setup(true)
    const kc = sharedKeychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    const B = scoped(kc, t.b, t.account)
    expect(await B.get(SVC, ACC)).toBeUndefined()
    expect(kc.data.get(`${SVC}\u0000${ACC}`)).toBe(S1)
    await B.set(SVC, ACC, S2)
    await B.delete(SVC, ACC)
    expect(kc.data.get(`${SVC}\u0000${ACC}`)).toBe(S1) // B's delete left it
    const D = scoped(kc, t.def as string, t.account)
    expect(await D.get(SVC, ACC)).toBe(S1) // the default home still gets its own
  })
  test('a delete that fails after the write loses nothing', async () => {
    const t = setup(true)
    const kc = sharedKeychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    kc.failDelete = true
    const A = scoped(kc, t.def as string, t.account)
    expect(await A.get(SVC, ACC)).toBe(S1)
    expect(kc.data.size).toBe(2) // in both places
    expect(await A.get(SVC, ACC)).toBe(S1)
  })
  test('removing on the default home also clears the legacy item, so it does not come back', async () => {
    const t = setup(true)
    const kc = sharedKeychain()
    kc.data.set(`${SVC}\u0000${ACC}`, S1)
    const D = scoped(kc, t.def as string, t.account)
    await D.delete(SVC, ACC)
    expect(kc.data.size).toBe(0)
    expect(await D.get(SVC, ACC)).toBeUndefined()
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
describe.each(['move', 'copy'] as const)('a legacy %s overlapping other work on the same item', (kind) => {
  function shared() {
    const t = setup(kind === 'move')
    const home = kind === 'move' ? (t.def as string) : t.a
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

  /** Runs `other` before (or after) the nth `security` command of one legacy read; says whether the read got that far. */
  async function during(
    s: ReturnType<typeof shared>,
    when: 'before' | 'after',
    n: number,
    other: () => Promise<unknown>,
  ): Promise<{ hit: boolean; got: string | undefined }> {
    let seen = 0
    let hit = false
    const step = async () => {
      if (seen++ !== n) return
      hit = true
      await other()
    }
    const got = await s.open({ [when]: step }).get(SVC, ACC)
    return { hit, got }
  }

  test('a set finished at any point of it is kept, and the read answers with one of the two secrets', async () => {
    for (const when of ['before', 'after'] as const) {
      let n = 0
      for (; ; n++) {
        const s = shared()
        await s.raw.set(SVC, ACC, S1)
        const { hit, got } = await during(s, when, n, () => s.open().set(SVC, ACC, S2))
        if (!hit) break
        expect([when, n, [S1, S2].includes(got as string)]).toEqual([when, n, true])
        expect([when, n, await s.open().get(SVC, ACC)]).toEqual([when, n, S2])
      }
      expect(n).toBeGreaterThanOrEqual(4) // own item, legacy item, write, read back
    }
  })

  test('another process finishing the same one at any point: the read still finds the secret', async () => {
    for (const when of ['before', 'after'] as const) {
      let n = 0
      for (; ; n++) {
        const s = shared()
        await s.raw.set(SVC, ACC, S1)
        const { hit, got } = await during(s, when, n, async () => {
          await s.raw.set(s.ns, ACC, S1)
          if (kind === 'move') await s.raw.delete(SVC, ACC)
        })
        if (!hit) break
        expect([when, n, got]).toEqual([when, n, S1])
        expect([when, n, await s.open().get(SVC, ACC)]).toEqual([when, n, S1])
      }
      expect(n).toBeGreaterThanOrEqual(4)
    }
  })

  test('a delete in the same process waits for it, so the secret does not come back', async () => {
    const s = shared()
    await s.raw.set(SVC, ACC, S1)
    let removal: Promise<void> | undefined
    const read = s.open({
      before: (cmd: FakeCommand) => {
        if (cmd === 'add' || cmd === 'update') removal ??= s.open().delete(SVC, ACC)
      },
    })
    await read.get(SVC, ACC)
    await removal
    expect(await s.raw.get(s.ns, ACC)).toBeUndefined()
  })

  if (kind === 'copy')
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

  test('a read that waited while its peer was removed does not copy the legacy secret back', async () => {
    const s = shared('other')
    await s.raw.set(SVC, ACC, S1)
    let second: Promise<string | undefined> | undefined
    const sent: FakeCommand[] = []
    let seen = 0
    const first = s.open(
      fakeSecurity(s.items, {
        before: async (cmd) => {
          if (cmd !== 'add') return
          // the second read misses and asks while the peer is still listed, then waits behind this one
          await new Promise<void>((asked) => {
            second = s.open(fakeSecurity(s.items, { before: (c) => void sent.push(c) }), asked).get(SVC, ACC)
          })
        },
        after: async () => {
          if (++seen !== 4) return
          s.peer.listed = false // `peer remove` in another process: the config entry first, then the secret
          await s.raw.delete(s.ns, ACC)
        },
      }),
    )
    await first.get(SVC, ACC)
    expect(second).toBeDefined()
    expect(await second).toBeUndefined()
    expect(sent).not.toContain('add') // a removed secret is not even written for a moment
    expect(await s.raw.get(s.ns, ACC)).toBeUndefined()
    expect(await s.raw.get(SVC, ACC)).toBe(S1) // never this home's to delete
  })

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

  test('a delete whose own half fails keeps only the current secret', async () => {
    const s = shared('default')
    await s.raw.set(SVC, ACC, S1)
    await s.raw.set(s.ns, ACC, S2)
    const half = s.open(refusing(s.items, (_a, stdin) => stdin === `delete-generic-password -s ${s.ns} -a ${ACC}\n`))
    await expect(half.delete(SVC, ACC)).rejects.toMatchObject({ code: 'unavailable' })
    expect(await s.open().get(SVC, ACC)).toBe(S2)
    expect(await s.raw.get(SVC, ACC)).toBeUndefined()
  })

  /** The default home's move of the legacy item, as seen from here: it is gone from the shared name. */
  const movedAway = (s: ReturnType<typeof shared>) => s.raw.delete(SVC, ACC)

  test('a config that cannot be read once the copy is written: the copy is kept, and marked when it can be read', async () => {
    const s = shared('other')
    await s.raw.set(SVC, ACC, S1)
    let seen = 0
    const unreadable = () => {
      if (++seen === 4) s.peer.listed = undefined
    }
    const read = s.open(fakeSecurity(s.items, { after: unreadable }))
    expect(await read.get(SVC, ACC)).toBe(S1)
    await movedAway(s)
    expect(await s.open().get(SVC, ACC)).toBe(S1) // still unreadable: nothing is deleted, nothing is marked
    expect(s.peer.marks).toBe(0)
    s.peer.listed = true
    expect(await s.open().get(SVC, ACC)).toBe(S1)
    expect(s.peer.marks).toBe(1)
  })

  test('a config that cannot be read before the copy: nothing is copied', async () => {
    const s = shared('other')
    await s.raw.set(SVC, ACC, S1)
    s.peer.listed = undefined
    expect(await s.open().get(SVC, ACC)).toBeUndefined()
    expect(await s.raw.get(s.ns, ACC)).toBeUndefined()
    expect(await s.raw.get(SVC, ACC)).toBe(S1)
  })

  test.each(['moved away', 'replaced', 'refused'] as const)(
    'a failed mark while the legacy item is %s: the copy may be the only one, so it stays until it can be marked',
    async (legacy) => {
      for (const later of [false, true]) {
        const s = shared('other')
        await s.raw.set(SVC, ACC, S1)
        s.peer.markFails = true
        const gone = () =>
          legacy === 'moved away' ? movedAway(s) : legacy === 'replaced' ? s.raw.set(SVC, ACC, S2) : undefined
        const refuseLegacy = (from: number) =>
          refusing(s.items, (argv, _i, n) => legacy === 'refused' && n >= from && argv.includes(SVC))
        if (later) {
          // the read-back is refused, so the copy waits for a later read
          await expect(s.open(refusing(s.items, (_a, _i, n) => n === 4)).get(SVC, ACC)).rejects.toMatchObject({
            code: 'locked',
          })
          await gone()
          await expect(s.open(refuseLegacy(1)).get(SVC, ACC)).rejects.toThrow('disk full')
        } else {
          let seen = 0
          const inner = refuseLegacy(3)
          const read = s.open(async (argv, stdin) => {
            const r = await inner(argv, stdin)
            if (++seen === 4) await gone()
            return r
          })
          await expect(read.get(SVC, ACC)).rejects.toThrow('disk full')
        }
        expect([later, await s.raw.get(s.ns, ACC)]).toEqual([later, S1])
        s.peer.markFails = false
        expect([later, await s.open().get(SVC, ACC)]).toEqual([later, S1])
        expect([later, s.peer.marks]).toEqual([later, 1])
      }
    },
  )
})
