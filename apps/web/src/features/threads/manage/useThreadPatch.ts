import type { ThreadT } from '@talos-app/protocol'
import { jcs, THREADS_FEATURE } from '@talos-app/protocol'
import { useRef, useState } from 'react'
import { NoAnswerError, NotSentError, TalosClientError, useTalos, useTalosClient } from '../../../lib/client.ts'
import { type Failure, failure, type Said } from '../../../lib/failure.ts'
import { macWords } from '../../../lib/hostWords.ts'
import { isPlainReason } from '../../../lib/plainReason.ts'
import { useFeature } from '../../../lib/v2Client.ts'
import { renumber } from '../../agent-config/patch.ts'

/** Threads in sidebar order (stable: equal `order` keeps file order). */
export function sortThreads(threads: readonly ThreadT[]): ThreadT[] {
  return threads.slice().sort((a, b) => a.order - b.order)
}

/**
 * The full thread list after the owner reordered `ids` (the threads shown in the reorder list). Those threads take the
 * slots they held between them in the new order; everything else (the inbox, archived threads) stays exactly where it
 * was. `order` is renumbered to match.
 */
export function reorderThreads(threads: readonly ThreadT[], ids: readonly string[]): ThreadT[] {
  const sorted = sortThreads(threads)
  const moved = new Set(ids)
  const queue = ids.map((id) => sorted.find((t) => t.id === id)).filter((t): t is ThreadT => t !== undefined)
  let i = 0
  return renumber(sorted.map((t) => (moved.has(t.id) ? (queue[i++] ?? t) : t)))
}

const RICH_KEYS = ['icon', 'color', 'topic'] as const

const same = (a: unknown, b: unknown) => a === b || (a !== undefined && b !== undefined && jcs(a) === jcs(b))

/** The keys of `next` that differ from `was`; `session_opts` one level down, so a setting the owner left alone stays out. */
function changedKeys(next: ThreadT, was: ThreadT, rich: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(next)) {
    if (k === 'id' || k === 'order' || v === undefined || same(v, was[k as keyof ThreadT])) continue
    if (k === 'session_opts' && was.session_opts) {
      const opts: Record<string, unknown> = {}
      for (const [o, ov] of Object.entries(v as Record<string, unknown>))
        if (!same(ov, (was.session_opts as Record<string, unknown>)[o])) opts[o] = ov
      for (const o of Object.keys(was.session_opts)) if ((v as Record<string, unknown>)[o] === undefined) opts[o] = null
      out.session_opts = opts
    } else out[k] = v
  }
  if (rich) for (const k of RICH_KEYS) if (next[k] === undefined && was[k] !== undefined) out[k] = null
  return out
}

/**
 * What goes on the wire (protocol audit O4). The Mac keeps any key a thread leaves out, so a thread it already has is sent
 * as its id, its place and only what the owner changed against `base` (the list this app read). Echoing the rest would
 * send back a fallback this build read for a value it does not understand (an `idle_park_min` past its range, a
 * `session_opts` it cannot read) over the Mac's real one. A new thread goes whole. A Mac that knows icon, color and topic
 * (`threads/2`) is sent `null` for each one the owner cleared.
 */
export function wireThreads(
  threads: readonly ThreadT[],
  rich: boolean,
  opts: {
    /** The threads as this app read them, before this save's edits. */
    base: readonly ThreadT[]
    /** Threads taken out from under their parent by this save: the bridge keeps a key left out, so the clear is said (null). */
    clearParent?: ReadonlySet<string>
    /** Keys sent for a thread even when they did not change (turning on an own session the config already names: the Mac judges by name). */
    always?: ReadonlyMap<string, Record<string, unknown>>
  },
): Array<Record<string, unknown>> {
  const before = new Map(opts.base.map((t) => [t.id, t]))
  return renumber(sortThreads(threads)).map((t) => {
    const was = before.get(t.id)
    const out: Record<string, unknown> = was
      ? { id: t.id, order: t.order, ...changedKeys(t, was, rich) }
      : Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined))
    if (!was && rich) for (const k of RICH_KEYS) if (out[k] === undefined) out[k] = null
    // named by the save, never inferred: a parent_id the schema could not read is also undefined here, and must be kept
    if (opts.clearParent?.has(t.id)) out.parent_id = null
    const keep = opts.always?.get(t.id)
    if (keep) Object.assign(out, keep)
    return out
  })
}

/** A change refused before it left this device (offline): nothing was sent, so nothing changed. */
export const OFFLINE_NOT_CHANGED = 'Not changed: you’re offline. Try again once you’re connected.'

/** The connection dropped after the change was sent and before the Mac answered: it may or may not have applied. */
export const DROPPED_MAYBE_CHANGED =
  'The connection dropped before your Mac answered, so this may not have changed. Check it once you’re connected.'

/** What the socket rejects a waiting request with when it closes (socket-connection, socket-lifecycle, socket-client-session). */
const DROPPED = new Set(['Connection lost', 'Offline', 'Closed'])

/**
 * The whole sentence for a change this device's connection stopped (not sent, or its answer lost), else null. It is the
 * entire message: a caller's own "Not saved." would be wrong for a change that may have applied.
 */
export function connectionRefusal(e: unknown): string | null {
  if (e instanceof NotSentError && e.code === 'internal') return OFFLINE_NOT_CHANGED
  if (e instanceof NoAnswerError && e.code === 'internal' && DROPPED.has(e.message)) return DROPPED_MAYBE_CHANGED
  return null
}

/**
 * The same sentence for a session control's stored outcome (session/store.ts keeps the raw text for the composer, which
 * puts a typed command back in the box): not sent ('local'), or its answer lost to a dropped connection.
 */
export function connectionRefusalOf(o: { code?: string; local?: boolean; text: string }): string | null {
  if (o.code !== 'internal') return null
  if (o.local) return OFFLINE_NOT_CHANGED
  return DROPPED.has(o.text) ? DROPPED_MAYBE_CHANGED : null
}

const REFUSED =
  "Your Mac couldn't accept that. Nothing was changed. If it keeps happening, tell the person who helps you with Talos."

const BAD_FOLDER = "Talos can't use that folder. Nothing was changed. Pick another one."

export const SAVE_FAILED = "Couldn't save. Try again."
export const SETTINGS_FILE_BROKEN =
  "Couldn't save. There's a problem with Talos's settings file on your Mac. Tell the person who helps you with Talos."
export const DELETE_WAITING_CARDS = 'It has cards waiting. Answer or dismiss its waiting cards first.'

/** Refusals a person can act on, by the Mac's own wording (bridge inbound-config.ts, protocol patches.ts and sub-threads.ts). */
const KNOWN: ReadonlyArray<readonly [RegExp, string]> = [
  [/^can't delete thread "[^"]*": it has cards waiting/, DELETE_WAITING_CARDS],
  [/^can't delete thread "[^"]*": "[^"]*" is under it/, 'Delete its sub-threads first.'],
  [
    /"([^"]*)" is not on its parent's MCP list/,
    'The thread above it doesn\'t allow "$1". Allow it there first, or leave it out here.',
  ],
  [
    /can't have a folder of its own while /,
    "It can't have a folder of its own yet. Give the thread above it a folder first, or update Talos on your Mac.",
  ],
  [
    /its folder must be inside "[^"]*"'s folder, or another folder that already exists/,
    "Pick a folder inside the folder of the thread above it, or another folder that already exists, but not that thread's own folder.",
  ],
  [
    /its folder must be inside "[^"]*"'s folder \(a folder elsewhere needs/,
    'Its folder must be inside the folder of the thread above it. To use one elsewhere, update Talos on your Mac first.',
  ],
  [/its folder must be inside "[^"]*"'s folder/, 'Its folder must be inside the folder of the thread above it.'],
  [
    /needs a folder for its own session: give /,
    'This thread needs a folder of its own. Give the thread above it a folder first, or update Talos on your Mac.',
  ],
  [
    /needs a folder for its own session: pick one inside /,
    'This thread needs a folder. Pick one inside the folder of the thread above it, or update Talos on your Mac so they can share one.',
  ],
  [/^config\.json was not written: /, SETTINGS_FILE_BROKEN],
  [/\bENOSPC\b/, "Couldn't save. Your Mac's disk is full. Free up some space, then try again."],
]
export function knownRefusal(said: string): string | undefined {
  for (const [wording, plain] of KNOWN) {
    const hit = wording.exec(said)
    if (hit) return plain.replace('$1', () => hit[1] ?? '')
  }
}

/** The Mac's reason when it is a sentence for a person: a thread is never named by its id. Else null. */
function plainSaid(said: string): string | null {
  const text = said.replace(/^thread "[^"]*": /, '').replace(/\bthread "[^"]*"/g, 'that thread')
  const first = text.charAt(0).toUpperCase() + text.slice(1)
  return first && isPlainReason(first) ? first : null
}

/** A saved-patch error as a sentence, shared with every setting that saves at once. The Mac's own refusal text is passed on in words, never swallowed into "couldn't save". */
export function friendlyPatchError(e: unknown, what: 'settings' | 'threads' = 'settings'): string {
  if (!(e instanceof TalosClientError)) return e instanceof Error && e.message ? e.message : 'Could not change that.'
  const conn = connectionRefusal(e)
  if (conn) return conn
  const said = e.message && e.message !== e.code ? e.message : ''
  const known = e.code === 'bad_frame' || e.code === 'thread_session_refused' ? knownRefusal(said) : undefined
  if (known) return known
  switch (e.code) {
    case 'config_conflict':
      return what === 'threads'
        ? 'Something else changed the threads at the same time. Your list is up to date now; try again.'
        : 'Something else changed these settings at the same time. They are up to date now; try again.'
    case 'thread_session_refused': {
      const why = plainSaid(said)
      if (why) return /^Your (?:Mac|computer)\b/.test(why) ? why : `Your Mac said no: ${why}`
      return /folder/i.test(said) ? BAD_FOLDER : REFUSED
    }
    case 'config_field_forbidden':
      return 'That setting can’t be changed here. Undo that edit and save again.'
    case 'bad_frame': {
      const why = plainSaid(said)
      if (why) return `Your Mac didn't accept that: ${why}`
      return /folder/i.test(said) ? BAD_FOLDER : REFUSED
    }
    case 'mac_offline':
      return macWords(said || "Your Mac is offline. Try again when it's back.")
    default:
      return plainSaid(said) ?? 'That may not have been saved. Check it before you try again.'
  }
}

/** The same sentence, with the exact reason for behind Details. */
export function patchFailure(e: unknown, what?: 'settings' | 'threads'): Failure {
  const text = friendlyPatchError(e, what)
  return connectionRefusal(e) ? { text } : failure(e, text)
}

/**
 * Saves thread edits through the owner-signed `config.patch` (the same path Settings uses; the relay cannot forge it).
 * Resolves true only once the Mac applied it. `rich` is true when the Mac keeps icon, color and topic (`threads/2`).
 * `apply` builds the new list from the LATEST threads in the store, never from a render's stale copy.
 */
export function useThreadPatch() {
  const client = useTalosClient()
  const threads = useTalos((s) => s.threads)
  const defaultThread = useTalos((s) => s.config?.default_thread ?? 'inbox')
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const rich = useFeature(THREADS_FEATURE) === 'on'
  const [err, setErr] = useState<Said | null>(null)
  const [busy, setBusy] = useState(false)
  const failed = useRef('')
  const apply = async (
    next: (latest: ThreadT[]) => ThreadT[],
    extra: Record<string, unknown> | (() => Record<string, unknown>) = {},
    opts: { clearParent?: ReadonlySet<string>; always?: ReadonlyMap<string, Record<string, unknown>> } = {},
  ): Promise<boolean> => {
    setErr(null)
    setBusy(true)
    try {
      const latest = sortThreads(client.store.getState().threads)
      const threads = wireThreads(next(latest), rich, {
        base: latest,
        clearParent: opts.clearParent,
        always: opts.always,
      })
      await client.patchConfig({ threads, ...(typeof extra === 'function' ? extra() : extra) })
      return true
    } catch (e) {
      const f = patchFailure(e, 'threads')
      failed.current = f.text
      setErr(f)
      return false
    } finally {
      setBusy(false)
    }
  }
  return { threads, defaultThread, macOnline, rich, err, busy, apply, setErr, failed }
}
