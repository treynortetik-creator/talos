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
   * The legacy item is left as it is. Default: never.
   */
  copyLegacyFor?: (service: string, account: string, real: string) => boolean
  /** Called after a copy was written and read back; if it throws, the copy is removed again and the read fails. */
  onCopy?: (service: string, account: string, real: string) => void
}

// A move or copy and a delete of one item run one at a time inside this process: a delete landing during a move would be undone by
// it. A plain set() never waits here: the store's create-only write is what keeps a move from replacing it.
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
    // none (any more), or an own item appeared: look again, as another read may have just moved it
    if (legacy === undefined || !(await create(ns, account, legacy)))
      return { took: false, value: await store.get(ns, account) }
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
  // A non-default home's copy of a legacy item (the caller says which are its own): the legacy item is never deleted or changed.
  // `ns` and `real` come from the one realpath of this call: the caller's checks use that path, never the raw home.
  const copyOf = async (service: string, account: string, ns: string, real: string): Promise<string | undefined> => {
    const { took, value } = await takeLegacy(service, account, ns, 'copied')
    if (!took) return value
    try {
      opts.onCopy?.(service, account, real)
    } catch (e) {
      // only the copy is taken back: a secret set since then is not ours to remove
      const now = await store.get(ns, account).catch(() => undefined)
      if (now !== undefined && now !== value) return now
      if (now !== undefined) await store.delete(ns, account).catch(() => undefined)
      throw e
    }
    logTaken('copied', account)
    return value
  }
  return {
    backend: store.backend,
    strength: store.strength,
    async get(service, account) {
      const { ns, takes, real } = resolveCall(service)
      const have = await store.get(ns, account)
      if (have !== undefined) return have
      if (!takes && !opts.copyLegacyFor?.(service, account, real)) return undefined
      return oneAtATime(`${ns} ${account}`, () =>
        takes ? moveOf(service, account, ns) : copyOf(service, account, ns, real),
      )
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
      await store.set(resolveCall(service).ns, account, value)
    },
    async delete(service, account) {
      const { ns, takes } = resolveCall(service)
      await oneAtATime(`${ns} ${account}`, async () => {
        await store.delete(ns, account)
        // a legacy copy this home could take over would come back on the next read
        if (takes) await store.delete(service, account)
      })
    },
  }
}
