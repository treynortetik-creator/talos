// Keychain-wide stores (the macOS Keychain, the Secret Service) key an item by (service, account) for the whole computer, so two
// Talos homes on one account would share and overwrite each other's secrets. This wraps such a store so every item is kept under
// `<service>.<h>`, h = the first 16 hex of SHA-256 of the real path of the Talos home. The per-home file store is left as it is.
//
// An item written before this (service without the suffix) is moved into the home's own name on the first read that misses, but only
// by the account's default home (~/.config/talos/app of the password-database home, compared by real path). Any other home never
// moves or deletes a legacy item, even when no default home exists yet: it is the default home's, and a home made later
// (TALOS_APP_HOME=/tmp/x) must not take it. It may only COPY one when its caller says the item is its own (`copyLegacyFor`;
// peer/secret-store.ts: the home's config has that peer), and a copy leaves the legacy item as it is. The move creates the new item only if it is
// still missing (in the Keychain that is one step, so it holds against another process too), reads it back, then deletes the legacy
// one: a newer secret is never overwritten, and a delete that fails loses nothing.
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { SecretStore } from '@talos-app/protocol'
import { accountHome } from '../talos.ts'
import { SecretError } from './store.ts'

/** The home's real path. A home that is not there cannot be named: refused, never hashed raw. */
function realHome(home: string): string {
  try {
    return realpathSync(home)
  } catch {
    throw new SecretError('unavailable', 'the Talos home folder is missing, so its secrets cannot be named')
  }
}

const suffixOfReal = (real: string): string => createHash('sha256').update(real).digest('hex').slice(0, 16)

/** The first 16 hex of sha256 of the home's real path. */
export function homeScopeSuffix(home: string): string {
  return suffixOfReal(realHome(home))
}

/** The service name a keychain-wide store keeps this home's item under. */
export const homeScopedService = (service: string, home: string): string => `${service}.${homeScopeSuffix(home)}`

/** Is this real path the account's default home? Only that home may read, move or delete a legacy (un-namespaced) item. */
function isDefaultReal(real: string, account: string | null): boolean {
  if (account === null) return false
  try {
    return realpathSync(join(account, '.config', 'talos', 'app')) === real
  } catch {
    return false // no default home folder
  }
}

/** Is this the account's default home? */
export function mayTakeLegacy(home: string, account: string | null = accountHome()): boolean {
  let real: string
  try {
    real = realpathSync(home)
  } catch {
    return false // this home is gone
  }
  return isDefaultReal(real, account)
}

export type HomeScopeOptions = {
  /** What kind of item this is, for the one log line of a move ("peer"). */
  kind: string
  /** One line when a legacy item is moved: the kind and the name only, never the secret. */
  log?: (line: string) => void
  /** The account's home (tests); default the real one. */
  account?: string | null
  /**
   * A home that is NOT the default may COPY (never move) a legacy item into its own name when this says yes for (service, account).
   * The legacy item is left as it is. Default: never. It is asked again when the read's turn comes and once the copy is written: what
   * removes the item takes away its yes first and deletes second, so a copy written too late for that delete is taken back here.
   * `undefined`: it can't tell now. Nothing is copied then, and a copy that was already written is neither marked nor removed: the
   * default home may have moved the legacy item since, so the copy may be the only one left.
   */
  copyLegacyFor?: (service: string, account: string, real: string) => boolean | undefined
  /**
   * Called after a copy was written and read back; if it throws, the read fails, and the copy is removed again if the legacy item
   * still holds the same value. A copy that stays is given to it again by the next read of the item in this process.
   */
  onCopy?: (service: string, account: string, real: string) => void
}

// A move or copy and a delete of one item run one at a time inside this process: a delete landing during a move would be undone by
// it. A plain set() never waits for a move or copy: the store's create-only write is what keeps one from replacing it. It waits only
// for a take-back's look and delete (`takeBacks`), which would otherwise delete the secret it has just stored.
// A store without that write (the Linux Secret Service, which the Mac never uses) still checks and then writes, so it keeps the race.
const itemQueues = new Map<string, Promise<unknown>>() // by "<service> <account>": the store refuses a name with a space
function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (itemQueues.get(key) ?? Promise.resolve()).then(fn)
  const tail = run
    .catch(() => undefined)
    .then(() => {
      if (itemQueues.get(key) === tail) itemQueues.delete(key)
    })
  itemQueues.set(key, tail)
  return run
}

// Copies not marked yet (`onCopy`): the item's queue key -> SHA-256 of the copy, so a secret set since is told apart. Noted before the
// copy is written, so one the key store then refuses to read back or take back is settled by the next read. Kept for this process
// only: after a restart such a copy reads as the home's own.
const unsettledCopies = new Map<string, string>()
// A take-back's look and delete, and the sets of the same item, never overlap inside this process, by the item's queue key: a set waits
// for a running take-back, and a take-back that finds a set under way leaves the copy noted. Sets never wait for each other.
const takeBacks = new Map<string, Promise<unknown>>()
const setsUnderWay = new Map<string, number>()
const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex')

export function homeScopedStore(store: SecretStore, home: string, opts: HomeScopeOptions): SecretStore {
  if (store.backend === 'file_0600') return store
  // The home's real path is resolved ONCE per call, and that one value names the item and decides the default-home check: a home
  // that is a symlink swapped between two lookups (to the default folder, during a store read) can never take a legacy item into
  // another home's name.
  const resolveCall = (service: string) => {
    const real = realHome(home)
    return {
      real,
      ns: `${service}.${suffixOfReal(real)}`,
      takes: isDefaultReal(real, opts.account === undefined ? accountHome() : opts.account),
    }
  }
  /** Writes the item only if there is none. A store without a create-only write gets a check, then a write. */
  const create = async (ns: string, account: string, value: string): Promise<boolean> => {
    if (store.setIfAbsent) return store.setIfAbsent(ns, account, value)
    if ((await store.get(ns, account)) !== undefined) return false
    await store.set(ns, account, value)
    return true
  }
  // Brings the legacy value into the home's own item and reads it back. `took`: the own item holds the legacy value, written here.
  // Otherwise `value` is what the own item holds now (someone else wrote it, so it is newer), and the legacy item is left alone.
  const takeLegacy = async (
    service: string,
    account: string,
    ns: string,
    verb: 'moved' | 'copied',
  ): Promise<{ took: boolean; value: string | undefined }> => {
    const legacy = await store.get(service, account)
    if (legacy !== undefined && verb === 'copied') unsettledCopies.set(`${ns} ${account}`, digestOf(legacy))
    // none (any more), or an own item appeared: look again, as another read may have just moved it
    if (legacy === undefined || !(await create(ns, account, legacy))) {
      unsettledCopies.delete(`${ns} ${account}`)
      return { took: false, value: await store.get(ns, account) }
    }
    const value = await store.get(ns, account)
    if (value === undefined) throw new SecretError('unavailable', `the ${verb} secret could not be read back`)
    return { took: value === legacy, value }
  }
  const logTaken = (verb: 'moved' | 'copied', account: string): void =>
    opts.log?.(
      `${verb} the ${opts.kind} secret "${account.replace(/^[a-z]+:/, '')}" to this Talos home's own key store item`,
    )
  const moveOf = async (service: string, account: string, ns: string): Promise<string | undefined> => {
    const { took, value } = await takeLegacy(service, account, ns, 'moved')
    if (!took) return value
    try {
      await store.delete(service, account)
    } catch {
      // kept in both places: nothing is lost, and the next read finds the new one
    }
    logTaken('moved', account)
    return value
  }
  // Marks a copy that was just written (or that an earlier read had to leave unsettled). It is taken back only when the caller says
  // the item is not this home's (any more), or when the mark fails while the legacy item still holds the same value. In doubt it
  // stays and stays noted: a copy too many is settled by a later read, a deleted secret can't come back.
  const settleCopy = async (
    service: string,
    account: string,
    ns: string,
    real: string,
    value: string,
  ): Promise<string | undefined> => {
    const key = `${ns} ${account}`
    let failed: { error: unknown } | undefined
    try {
      const ours = opts.copyLegacyFor?.(service, account, real)
      if (ours === undefined) return value
      if (ours) {
        opts.onCopy?.(service, account, real)
        unsettledCopies.delete(key)
        logTaken('copied', account)
        return value
      }
    } catch (error) {
      failed = { error }
    }
    // Only the copy is taken back: a secret set since then is not ours to remove. A set() of this process also drops the note, which
    // tells it apart when the value is the same. The key store has no "delete if equal", so another process that acts between a look
    // and the delete after it (a new secret set, or the default home moving the legacy item) can still lose this home's item.
    const takeBack = async (): Promise<string | undefined> => {
      const mayBeOnlyOne = failed && (await store.get(service, account).catch(() => undefined)) !== value
      try {
        const now = await store.get(ns, account)
        if (now !== undefined && (now !== value || !unsettledCopies.has(key))) {
          unsettledCopies.delete(key)
          return now
        }
        if (now !== undefined && mayBeOnlyOne) throw failed?.error
        if (now !== undefined) await store.delete(ns, account)
      } catch (refused) {
        // kept on purpose, or refused (which is not "no item"): the copy may still be there, so it stays noted for the next read
        throw failed ? failed.error : refused
      }
      unsettledCopies.delete(key)
      if (failed) throw failed.error
      return undefined
    }
    if (setsUnderWay.has(key)) {
      if (failed) throw failed.error
      return undefined
    }
    const run = takeBack()
    takeBacks.set(
      key,
      run.catch(() => undefined),
    )
    try {
      return await run
    } finally {
      takeBacks.delete(key)
    }
  }
  // A non-default home's copy of a legacy item (the caller says which are its own): the legacy item is never deleted or changed.
  // `ns` and `real` come from the one realpath of this call: the caller's checks use that path, never the raw home.
  const copyOf = async (service: string, account: string, ns: string, real: string): Promise<string | undefined> => {
    const key = `${ns} ${account}`
    const left = unsettledCopies.get(key)
    if (left !== undefined) {
      const now = await store.get(ns, account)
      if (now !== undefined && digestOf(now) === left) return settleCopy(service, account, ns, real, now)
      unsettledCopies.delete(key)
      if (now !== undefined) return now
    }
    // asked again: the peer may have been removed while this read waited its turn
    if (!opts.copyLegacyFor?.(service, account, real)) return store.get(ns, account)
    const { took, value } = await takeLegacy(service, account, ns, 'copied')
    if (!took || value === undefined) {
      unsettledCopies.delete(key)
      return value
    }
    return settleCopy(service, account, ns, real, value)
  }
  return {
    backend: store.backend,
    strength: store.strength,
    async get(service, account) {
      const { ns, takes, real } = resolveCall(service)
      const key = `${ns} ${account}`
      const have = await store.get(ns, account)
      if (have !== undefined && !unsettledCopies.has(key)) return have
      if (have === undefined && !takes && !opts.copyLegacyFor?.(service, account, real)) return undefined
      return oneAtATime(key, () => (takes ? moveOf(service, account, ns) : copyOf(service, account, ns, real)))
    },
    /** Read-only: the home's own item, then the legacy one this home could take or copy. Nothing is read, moved or copied. */
    async has(service, account) {
      const { ns, takes, real } = resolveCall(service)
      const own = await store.has(ns, account)
      if (own !== false) return own
      if (!takes && !opts.copyLegacyFor?.(service, account, real)) return false
      return store.has(service, account)
    },
    async set(service, account, value) {
      const { ns } = resolveCall(service)
      const key = `${ns} ${account}`
      while (takeBacks.has(key)) await takeBacks.get(key)
      setsUnderWay.set(key, (setsUnderWay.get(key) ?? 0) + 1)
      try {
        await store.set(ns, account, value)
        unsettledCopies.delete(key)
      } finally {
        const left = (setsUnderWay.get(key) ?? 1) - 1
        if (left > 0) setsUnderWay.set(key, left)
        else setsUnderWay.delete(key)
      }
    },
    async delete(service, account) {
      const { ns, takes } = resolveCall(service)
      await oneAtATime(`${ns} ${account}`, async () => {
        // The legacy item goes first: this home would take it over again on the next read. If either delete fails, the caller gets
        // the error and only the current secret can still be read, never the older one.
        if (takes) await store.delete(service, account)
        await store.delete(ns, account)
        unsettledCopies.delete(`${ns} ${account}`)
      })
    },
  }
}
