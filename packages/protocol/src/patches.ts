// RFC 7386 JSON merge patch and the config.patch allowlist walk (spec 3.4). Shared by the bridge (enforces), the web
// app (builds) and the testkit fakes, so all of them agree on which paths a patch may touch.
import { IntegrationId } from './ids.ts'
import { libraryPinsWritable } from './library-pins.ts'
import { BRIDGE_TOTAL_CAP_ENFORCED, MAX_THREADS } from './models.ts'
import { parseNyxUrl } from './nyx.ts'
import { PHONE_PATCH_ENTRIES } from './settings-table.ts'
import { snoozedWritable } from './snoozed.ts'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * RFC 7386 MergePatch. Objects merge recursively, `null` deletes a key, arrays and scalars replace. Never mutates its
 * inputs, and drops `__proto__` / `constructor` / `prototype` keys outright, so a caller that skips checkConfigPatch
 * still can't write them.
 */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function applyMergePatch(target: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch
  const out: Record<string, unknown> = isObject(target) ? { ...target } : {}
  for (const k of UNSAFE_KEYS) delete out[k]
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k)) continue
    if (v === null) {
      delete out[k]
    } else {
      Object.defineProperty(out, k, {
        value: applyMergePatch(out[k], v),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  return out
}

export type ConfigPatchCheck =
  | {
      ok: true
      /** The patch sets where bug reports are sent: the relay checks the address before it takes the patch. */
      setsBugWebhook?: true
    }
  | { ok: false; path: string }

/**
 * Walks a `config.patch` against the settings table (`settings-table.ts`). A top-level entry (`agent`) allows its whole subtree; a dotted
 * entry (`work.enabled`, `work.thread`) allows only that leaf. Returns the first forbidden path (the bridge answers
 * `config_field_forbidden`). `trust_mode` must be a boolean or null. No change asks for a passkey step-up: the owner's ruling of
 * 2026-11-14 removed it everywhere but sign-in (a signed tap is the approval).
 */
export function checkConfigPatch(patch: unknown): ConfigPatchCheck {
  if (!isObject(patch)) return { ok: false, path: '' }
  const whole = new Set<string>()
  const leaves = new Map<string, Set<string>>()
  for (const entry of PHONE_PATCH_ENTRIES) {
    const dot = entry.indexOf('.')
    if (dot < 0) whole.add(entry)
    else {
      const top = entry.slice(0, dot)
      if (!leaves.has(top)) leaves.set(top, new Set())
      leaves.get(top)?.add(entry.slice(dot + 1))
    }
  }
  for (const [k, v] of Object.entries(patch)) {
    if (whole.has(k)) continue
    const allowed = leaves.get(k)
    if (!allowed || !isObject(v)) return { ok: false, path: k } // includes `null`, which would delete the whole section
    for (const sub of Object.keys(v)) {
      if (!allowed.has(sub)) return { ok: false, path: `${k}.${sub}` }
    }
    // a work list is written strictly: every entry is an id this build knows
    if (k === 'work' && 'enabled' in v) {
      const e = (v as Record<string, unknown>).enabled
      const known = (x: unknown) => IntegrationId.safeParse(x).success
      if (e !== null && (!Array.isArray(e) || !e.every(known))) return { ok: false, path: 'work.enabled' }
    }
  }
  // Nyx's address is checked again here, where it is saved: https only, whatever the sender's form did
  const memory = patch.memory
  if (isObject(memory) && 'nyx_url' in memory) {
    const v = memory.nyx_url
    if (v !== null && parseNyxUrl(v) === null) return { ok: false, path: 'memory.nyx_url' }
  }
  // pins are written strictly: one bad entry refuses the patch, where reading the file would quietly drop it
  if ('library_pins' in patch && !libraryPinsWritable(patch.library_pins)) return { ok: false, path: 'library_pins' }
  if ('snoozed' in patch && !snoozedWritable(patch.snoozed)) return { ok: false, path: 'snoozed' }
  if ('trust_mode' in patch) {
    const v = patch.trust_mode
    if (v !== null && typeof v !== 'boolean') return { ok: false, path: 'trust_mode' }
  }
  if ('bug_webhook_url' in patch) {
    const v = patch.bug_webhook_url
    if (v !== null && (typeof v !== 'string' || v.length > 2048)) return { ok: false, path: 'bug_webhook_url' }
    return { ok: true, setsBugWebhook: true }
  }
  return { ok: true }
}

/**
 * Thread-level patch semantics for a `config.patch` that carries `threads` (docs/THREADS.md). The array replaces the
 * list (order, membership), but inside a thread that already exists a key the client left out keeps its current value,
 * so an older app that doesn't know `color` or `topic` can't wipe them by editing something else. A key sent as `null`
 * is cleared. `session_opts` is merged the same way one level down: a setting the client leaves out (`mcp_allow`, from a
 * build that doesn't know it) keeps its value, and `null` clears it; a `session_opts` that is not an object is passed
 * through for the schema to refuse. Never mutates its inputs; non-object entries are passed through the same way.
 */
export function resolveThreadsPatch(current: readonly unknown[], patched: unknown): unknown {
  if (!Array.isArray(patched)) return patched
  const byId = new Map<string, Record<string, unknown>>()
  for (const t of current) if (isObject(t) && typeof t.id === 'string') byId.set(t.id, t)
  return patched.map((t) => {
    if (!isObject(t)) return t
    const was = typeof t.id === 'string' ? byId.get(t.id) : undefined
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(was ?? {})) if (!UNSAFE_KEYS.has(k) && !(k in t)) out[k] = v
    for (const [k, v] of Object.entries(t)) if (!UNSAFE_KEYS.has(k) && v !== null) out[k] = v
    if (isObject(t.session_opts)) out.session_opts = mergeOpts(was?.session_opts, t.session_opts)
    return out
  })
}

/** `session_opts` from a patch over the current one: keys left out are kept, `null` clears a key. */
function mergeOpts(current: unknown, patched: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (isObject(current))
    for (const [k, v] of Object.entries(current)) if (!UNSAFE_KEYS.has(k) && !(k in patched)) out[k] = v
  for (const [k, v] of Object.entries(patched)) if (!UNSAFE_KEYS.has(k) && v !== null) out[k] = v
  return out
}

/** Patch-time rules the stored-config check can't take (a config that already breaks them must still load). */
export function threadPatchIssue(config: {
  threads: ReadonlyArray<{ id: string; archived: boolean }>
  default_thread: string
}): string | null {
  const d = config.threads.find((t) => t.id === config.default_thread)
  if (d?.archived) return "the default thread can't be archived: make another thread the default first"
  return null
}

type ThreadRow = {
  id: string
  archived: boolean
  kind?: string
  parent_id?: string | undefined
}

export const activeThreadCount = (threads: ReadonlyArray<{ archived: boolean }>): number =>
  threads.filter((t) => !t.archived).length

/** The threads that count toward MAX_THREADS: all of them while the Mac enforces the total (BRIDGE_TOTAL_CAP_ENFORCED), else the live ones. */
export const countedThreads = (
  threads: ReadonlyArray<{ archived: boolean }>,
  total = BRIDGE_TOTAL_CAP_ENFORCED,
): number => (total ? threads.length : activeThreadCount(threads))

/** The sentence for a refused new or restored thread. */
export const threadLimitWords = (total = BRIDGE_TOTAL_CAP_ENFORCED): string =>
  total
    ? `at most ${MAX_THREADS} threads, including archived ones; delete an archived thread to make room`
    : `at most ${MAX_THREADS} active threads; archive or delete a thread to make room`

/**
 * The thread limit, judged on what a write would change: refused only when it takes the count past the limit AND raises it
 * (a new thread, or a restore under a live-only count), so a config already over the limit can still be edited, archived and
 * deleted down.
 */
export function activeThreadsIssue(
  before: { threads: ReadonlyArray<{ archived: boolean }> },
  after: { threads: ReadonlyArray<{ archived: boolean }> },
  total = BRIDGE_TOTAL_CAP_ENFORCED,
): string | null {
  const now = countedThreads(after.threads, total)
  if (now <= MAX_THREADS || now <= countedThreads(before.threads, total)) return null
  return threadLimitWords(total)
}

/**
 * Deleting a thread is a patch whose thread list leaves it out. That is allowed for an ARCHIVED thread and nothing else: never
 * the inbox, the default thread, Main (`general`, `main`), a live thread, or a thread another one is still under. Null when every
 * thread the patch drops may go; else the words for the first that may not.
 */
export function threadRemovalIssue(
  before: { threads: ReadonlyArray<ThreadRow>; default_thread: string },
  after: { threads: ReadonlyArray<ThreadRow>; default_thread: string },
): string | null {
  const kept = new Set(after.threads.map((t) => t.id))
  for (const t of before.threads) {
    if (kept.has(t.id)) continue
    const said = `can't delete thread "${t.id}"`
    if (t.kind === 'system' || t.id === 'inbox' || t.id === 'general' || t.id === 'main')
      return `${said}: the inbox and Main stay`
    if (t.id === before.default_thread || t.id === after.default_thread) return `${said}: it is the default thread`
    if (!t.archived) return `${said}: archive it first, only an archived thread can be deleted`
    const child = after.threads.find((x) => x.parent_id === t.id)
    if (child) return `${said}: "${child.id}" is under it`
  }
  return null
}

/** `after` with the threads `before` has and it has not added to `deleted_threads` (the Mac's own record: a patch cannot name that key). */
export function withDeletedThreads<
  C extends { threads: ReadonlyArray<{ id: string }>; deleted_threads?: string[] | undefined },
>(before: { threads: ReadonlyArray<{ id: string }>; deleted_threads?: string[] | undefined }, after: C): C {
  const kept = new Set(after.threads.map((t) => t.id))
  const gone = before.threads.map((t) => t.id).filter((id) => !kept.has(id))
  const all = [...new Set([...(before.deleted_threads ?? []), ...gone])]
  if (all.length === 0) return after
  return { ...after, deleted_threads: all }
}

/** A thread made under the id of a deleted one is refused: anything still keyed by that id would be inherited by it. */
export function reusedThreadIssue(
  before: { threads: ReadonlyArray<{ id: string }>; deleted_threads?: string[] | undefined },
  after: { threads: ReadonlyArray<{ id: string }> },
): string | null {
  const had = new Set(before.threads.map((t) => t.id))
  const dead = new Set(before.deleted_threads ?? [])
  const again = after.threads.find((t) => !had.has(t.id) && dead.has(t.id))
  return again ? `thread id "${again.id}" belonged to a thread that was deleted; pick another id` : null
}
