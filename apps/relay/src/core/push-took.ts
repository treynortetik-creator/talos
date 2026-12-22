// Which devices already took one event's push, so that trying again rings only the ones that did not. An event is what the owner is told
// about once (one wait of a session, one quiet window's summary, one Mac alert); the caller names it, and forgets it when it is over.
import { createHash } from 'node:crypto'
import type { Store } from './store.ts'

export const TOOK_PREFIX = 'push_took:'
const BAD_PREFIX = 'push_bad_token:'
/** Sends in a row that Apple refused for a bad token before that phone no longer counts as one still to be told. */
export const BAD_TOKEN_SENDS = 15

/**
 * How long until a push that no phone took is tried again, after `tries` sends: 1, 2, 4 and 8 minutes, then every hour for as long as what
 * it tells of is still open. A device that took it is not rung again.
 */
export const pushRetryMs = (tries: number): number => (tries < 5 ? 60_000 * 2 ** (tries - 1) : 60 * 60_000)

export const phoneTaker = (deviceId: string) => `phone:${deviceId}`
/** The endpoint is a secret address, so only its hash is kept. */
export const webTaker = (endpoint: string) => `web:${createHash('sha256').update(endpoint).digest('hex').slice(0, 32)}`
export const NTFY_TAKER = 'ntfy'

function read(store: Store, event: string): string[] {
  try {
    const v = JSON.parse(store.getState(TOOK_PREFIX + event) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** The devices that took every one of these events. One push for several events is news to a device that missed any of them. */
export function tookAll(store: Store, events: readonly string[]): Set<string> {
  const [first = [], ...rest] = events.map((e) => read(store, e))
  return new Set(first.filter((id) => rest.every((r) => r.includes(id))))
}

/** The push has left by the time anything is written here, so a full disk must not turn it into a failed one: at worst a device rings again. */
function quietly(write: () => void): void {
  try {
    write()
  } catch {
    /* the store's own errors are logged where it is written for its own sake */
  }
}

export const cardEvent = (cardId: string) => `card:${cardId}`

export function noteTook(store: Store, events: readonly string[], ids: readonly string[]): void {
  if (ids.length === 0) return
  quietly(() => {
    for (const e of events) store.setState(TOOK_PREFIX + e, JSON.stringify([...new Set([...read(store, e), ...ids])]))
  })
}

export function forgetTook(store: Store, event: string): void {
  quietly(() => {
    if (store.getState(TOOK_PREFIX + event) !== null) store.deleteState(TOOK_PREFIX + event)
  })
}

/**
 * Counts Apple's "bad token" answers in a row for one phone's token; true once there were BAD_TOKEN_SENDS. The token is not deleted (a
 * mistyped setting on the relay gives the same answer) and every new push still tries it: one that gets through clears the count.
 */
export function badToken(store: Store, dev: { deviceId: string; token: string }, bad: boolean): boolean {
  const key = BAD_PREFIX + dev.deviceId
  let count = 0
  quietly(() => {
    const had = store.getState(key)
    if (!bad) {
      if (had !== null) store.deleteState(key)
      return
    }
    const hash = createHash('sha256').update(dev.token).digest('hex').slice(0, 16)
    const [of, n] = had?.split(':') ?? []
    count = (of === hash ? Number(n) || 0 : 0) + 1
    if (count <= BAD_TOKEN_SENDS) store.setState(key, `${hash}:${count}`)
  })
  return count >= BAD_TOKEN_SENDS
}
