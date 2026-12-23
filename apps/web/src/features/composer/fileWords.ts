// The words of "Send as a text file", kept aside in the device's draft store while their file exists only in memory.
//
// One entry per file: the chip it belongs to, the words, and the tab that made it. The list lives under `file:<thread>` (a
// thread id never holds a colon, so it cannot be a thread's own draft). An entry goes when the send that carried its file is
// accepted, or when the owner removes the file and the draft holds the words again. A page that opens finds the entries its
// own tab left behind, whose file is gone with the page, and puts them back in front of the draft.
//
// Tabs: the app has no tab identity of its own, so each window keeps one in sessionStorage (per window, kept over a reload, as
// the terminal's picked tab is), and holds a Web Lock named for it for the life of its page. A tab takes its own entries, and
// another tab's only when `navigator.locks.query()` shows that tab's lock is not held, which means that tab is gone. Where the
// API is missing, an entry made more than 24 hours ago may be taken. Taking and changing the list is serialised across tabs
// (a lock per thread), and an entry is deleted only after the draft holding its words is saved.
import type { Storage } from '../../lib/storage.ts'

export type KeptWords = { chip: string; text: string; tab: string; at?: number }

const key = (threadId: string) => `file:${threadId}`
const TAB_KEY = 'talos.composer.tab'
const fresh = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
let memoryTab: string | undefined

const readStored = (): string => {
  try {
    let v = sessionStorage.getItem(TAB_KEY)
    if (!v) {
      v = fresh()
      sessionStorage.setItem(TAB_KEY, v)
    }
    return v
  } catch {
    memoryTab ??= fresh()
    return memoryTab
  }
}
const storeId = (id: string): void => {
  try {
    sessionStorage.setItem(TAB_KEY, id)
  } catch {
    memoryTab = id
  }
}

/** This window's id. Without sessionStorage it lasts as long as the page. Settled by `tabReady`, which every change awaits. */
export function tabId(): string {
  void tabReady()
  return readStored()
}

/**
 * Makes the stored id this page's own and holds its lock for the life of the page. A duplicated tab (Duplicate tab, a window
 * opened with an opener) copies sessionStorage and so the id of a tab that is still open: its lock is then held, the request
 * (ifAvailable) is not granted, and this page takes a new id and holds that one instead. Without the locks API the stored id is
 * all there is.
 */
// Per locks object: the locks of one page (the real navigator.locks never changes) are what the granted ids belong to.
const readyFor = new WeakMap<object, Set<string>>()
// One request at a time per page: two calls at once (the first tabId() and a save) would otherwise both ask, and this page's own
// lock would refuse the second, which would then take a new id and strand the page's words under the first one.
const settling = new WeakMap<object, Promise<string>>()
export function tabReady(): Promise<string> {
  const l = locksApi()
  if (!l) return Promise.resolve(readStored())
  const mine = readyFor.get(l) ?? readyFor.set(l, new Set()).get(l)
  if (mine?.has(readStored())) return Promise.resolve(readStored())
  const going = settling.get(l)
  if (going) return going
  const run = settle(l).finally(() => settling.delete(l))
  settling.set(l, run)
  return run
}
async function settle(l: Locks): Promise<string> {
  for (;;) {
    const id = readStored()
    const mine = readyFor.get(l) ?? readyFor.set(l, new Set()).get(l)
    if (mine?.has(id)) return id
    const granted = await new Promise<boolean>((resolve) => {
      void Promise.resolve(
        l.request(`${LOCK_TAB}${id}`, { ifAvailable: true }, (lock) => {
          resolve(lock !== null)
          return lock === null ? undefined : new Promise<never>(() => {}) // held: the callback never ends
        }),
      ).catch(() => resolve(false))
    })
    if (granted) {
      mine?.add(id)
      return id
    }
    if (readStored() === id) storeId(fresh())
  }
}

const LOCK_TAB = 'talos-composer-tab:'
const LOCK_LIST = 'talos-composer-kept:'
const DAY_MS = 24 * 60 * 60 * 1000
type Locks = {
  request(name: string, cb: (lock: unknown) => unknown): Promise<unknown>
  request(name: string, o: { ifAvailable: boolean }, cb: (lock: unknown) => unknown): Promise<unknown>
  query(): Promise<{ held?: { name?: string }[] }>
}
const locksApi = (): Locks | undefined => {
  const l = (globalThis.navigator as { locks?: Locks } | undefined)?.locks
  return l && typeof l.request === 'function' && typeof l.query === 'function' ? l : undefined
}
/** The names of the locks held now: null where there is no locks API, undefined when it would not say. */
async function heldNames(): Promise<Set<string> | null | undefined> {
  const l = locksApi()
  if (!l) return null
  try {
    return new Set(((await l.query()).held ?? []).map((h) => h.name ?? ''))
  } catch {
    return undefined
  }
}
/** Whether another tab is known to be open now. Where the browser can not say, it is not. */
export async function otherTabOpen(tab: string): Promise<boolean> {
  return tab !== tabId() && (await heldNames())?.has(`${LOCK_TAB}${tab}`) === true
}
/** Whether this tab may take an entry. Not knowing is never a yes. */
function takeable(e: KeptWords, held: Set<string> | null | undefined): boolean {
  if (e.tab === tabId()) return true
  if (held === undefined) return false
  if (held) return !held.has(`${LOCK_TAB}${e.tab}`)
  return e.at !== undefined && Date.now() - e.at > DAY_MS
}

const isKept = (v: unknown): v is KeptWords =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as KeptWords).chip === 'string' &&
  typeof (v as KeptWords).text === 'string' &&
  typeof (v as KeptWords).tab === 'string' &&
  ((v as KeptWords).at === undefined || typeof (v as KeptWords).at === 'number')

export async function loadKept(storage: Storage, threadId: string): Promise<KeptWords[]> {
  const v = await storage.get<unknown>('drafts', key(threadId))
  return Array.isArray(v) ? v.filter(isKept) : []
}

/**
 * Changes to one thread's list run one after the other: in this page (a queue) and across tabs (a lock per thread, where the
 * browser has locks), so two of them never overwrite each other.
 */
const queues = new Map<string, Promise<unknown>>()
export function exclusive<T>(threadId: string, job: () => Promise<T>): Promise<T> {
  const l = locksApi()
  const guarded = () => (l ? (l.request(`${LOCK_LIST}${threadId}`, job) as Promise<T>) : job())
  const run = (queues.get(threadId) ?? Promise.resolve()).then(guarded, guarded)
  queues.set(
    threadId,
    run.catch(() => {}),
  )
  return run
}
async function write(storage: Storage, threadId: string, list: KeptWords[]): Promise<void> {
  if (list.length > 0) await storage.put('drafts', key(threadId), list)
  else await storage.del('drafts', key(threadId))
}

/** Keeps the words of one file. Throws when they could not be saved: the caller must not empty the box then. */
export const keepWords = (storage: Storage, threadId: string, chip: string, text: string): Promise<void> =>
  exclusive(threadId, async () => {
    const tab = await tabReady()
    const list = await loadKept(storage, threadId)
    await write(storage, threadId, [
      ...list.filter((e) => !(e.tab === tab && e.chip === chip)),
      { chip, text, tab, at: Date.now() },
    ])
  })

/** Drops this tab's entries of these files. */
export const dropKept = (storage: Storage, threadId: string, chips: string[]): Promise<void> =>
  exclusive(threadId, async () => {
    const tab = await tabReady()
    const list = await loadKept(storage, threadId)
    const next = list.filter((e) => !(e.tab === tab && chips.includes(e.chip)))
    if (next.length !== list.length) await write(storage, threadId, next)
  })

/**
 * What a box does on opening: the stored draft with the words of every entry this tab may take (its own whose file is gone with
 * the last page, and a closed tab's) put in front of it, oldest first. A file still in the chip list, or in a send that has not
 * been answered, keeps its words in it. The draft is saved with the words BEFORE their entries go; if that save fails the
 * entries stay for the next open. The whole step holds the thread's list lock, so two boxes or two tabs never take one entry twice.
 */
export function restoreKept(
  storage: Storage,
  threadId: string,
  o: {
    isLive(chip: string): boolean
    load(): Promise<string>
    save(text: string): Promise<void>
    finish(text: string, restored: boolean): Promise<void>
  },
): Promise<void> {
  return exclusive(threadId, async () => {
    await tabReady() // this tab's id is its own, and its lock is held, before any entry is judged
    const d = await o.load().catch(() => '') // an unreadable draft must not hold a prefill back forever
    const kept = await loadKept(storage, threadId).catch(() => [])
    const held = await heldNames()
    const mine = kept.filter(
      (e) => takeable(e, held) && !(e.tab === tabId() && (o.isLive(e.chip) || isHeld(threadId, e.chip))),
    )
    if (mine.length === 0) return o.finish(d, false)
    // Words the draft already holds (a restore that was saved but whose entries were not yet dropped) are not put in again.
    const words = mine.map((e) => e.text).filter((t) => !d.includes(t))
    const merged = [...words, ...(d.trim() ? [d] : [])].join('\n\n')
    try {
      await o.save(merged)
      const now = await loadKept(storage, threadId)
      await write(
        storage,
        threadId,
        now.filter((e) => !mine.some((m) => m.tab === e.tab && m.chip === e.chip)),
      )
    } catch {
      // not written: the entries stay for the next open
    }
    return o.finish(merged, true)
  })
}

/**
 * Files of a send that has not been answered yet. They are in no box and in no chip list, so an open of the thread must not
 * take their entries meanwhile: the send may still be accepted. Returns the call that lets them go (accepted, refused or failed).
 */
const inFlight = new Map<string, Set<string>>()
export function holdWords(threadId: string, chips: string[]): () => void {
  if (chips.length === 0) return () => {}
  const set = inFlight.get(threadId) ?? new Set<string>()
  for (const c of chips) set.add(c)
  inFlight.set(threadId, set)
  return () => {
    for (const c of chips) set.delete(c)
  }
}
export const isHeld = (threadId: string, chip: string): boolean => inFlight.get(threadId)?.has(chip) === true
export const forgetHeld = (): void => inFlight.clear()
