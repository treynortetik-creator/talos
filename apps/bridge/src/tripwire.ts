// Tripwire for the two files whose contents decide who is trusted: devices.json and the security fields of config.json.
// The bridge remembers a hash of each in <home>/tripwire.json. A write the app makes itself (the CLI or the bridge) goes
// through `recordedWrite`, which tells the bridge first and records the new hash after. A change nobody recorded was made
// from outside the app, and the bridge posts one line in the main thread. It then takes the new state as the baseline, so
// it speaks once per change; it does not undo anything.
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { jcs, SETTINGS_PLACES } from '@talos-app/protocol'
import { writeFileAtomic, writeJsonAtomic } from './fsutil.ts'

export type WatchedFile = 'config' | 'devices'
const NAME: Record<WatchedFile, string> = { config: 'config.json', devices: 'devices.json' }
const MARKER_FRESH_MS = 30_000
const EVERY_MS = 30_000

/** What the bridge remembers about one file: the hash, the last hashes it passed through, and one hash per top-level field. */
type Meta = Record<string, { n: string; r: boolean }>
type Entry = { h: string; hist: string[]; fields: Record<string, string>; meta?: Meta }
type Baseline = Partial<Record<WatchedFile, Entry>>
const HISTORY = 16

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
/**
 * The hash of one watched value. A value canonical JSON refuses (a number JSON reads as Infinity, a lone surrogate) is hashed as a
 * fixed marker of its text instead of throwing: a throw here would silence every alert and stop the grants being pruned.
 */
const fieldHash = (v: unknown): string => {
  try {
    return sha(jcs(v))
  } catch {
    return sha(`(invalid)${String(v)}`)
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable'
  }
}

/**
 * The fields that matter in a watched file, each hashed on its own, and the hash of all of them. An edit to anything else
 * (rev, thread names) changes nothing here. The field names are what an alert may say; the values never are.
 */
export function securityState(
  home: string,
  which: WatchedFile,
): { h: string; fields: Record<string, string>; meta?: Meta } {
  const raw = readJson(join(home, NAME[which])) as Record<string, unknown> | string
  let fields: Record<string, string>
  let meta: Meta | undefined
  if (typeof raw === 'string' || raw === null || typeof raw !== 'object') fields = { '(file)': sha(String(raw)) }
  else if (which === 'devices') {
    const list = Array.isArray(raw.devices) ? (raw.devices as Record<string, unknown>[]) : []
    fields = {}
    meta = {}
    for (const d of list) {
      fields[`devices:${String(d.id)}`] = fieldHash({ key: d.pubkey_jwk ?? null, revoked: d.revoked_at ?? null })
      // labels and the revoked flag are kept to word a notice; they are not part of the hash, and no key is kept
      meta[String(d.id)] = { n: label(d.name), r: Boolean(d.revoked_at) }
    }
  } else {
    const work = (raw.work ?? {}) as Record<string, unknown>
    fields = {
      trust_mode: fieldHash(raw.trust_mode ?? null),
      // `mirror` left the schema with the mirror feature; it stays hashed so the baseline stored before the upgrade still matches
      mirror: fieldHash(raw.mirror ?? null),
      permission_relay: fieldHash(raw.permission_relay ?? null),
      dedicated: fieldHash(raw.dedicated ?? null),
      work: fieldHash(work.enabled ?? null),
    }
    // what a session is allowed without a card: the action kinds and the tool rules (always-allow.ts, always-allow-tools.ts)
    for (const k of GRANT_FIELDS) fields[k] = fieldHash(raw[k] ?? null)
  }
  const keys = Object.keys(fields).sort()
  return { h: sha(jcs(keys.map((k) => [k, fields[k]]))), fields, ...(meta ? { meta } : {}) }
}

/** A device label is text the device chose: one short printable line, no quote that could end the notice's own quoting. */
function label(name: unknown): string {
  const t = String(name ?? '')
    .replace(/[^\p{L}\p{N} ._()-]/gu, '')
    .trim()
    .slice(0, 40)
  return t || '(no name)'
}

/** The config fields that grant a session something without a card: watched like the trust fields. */
const GRANT_FIELDS = ['always_allow', 'always_allow_tools'] as const

/** A baseline written before the grant fields were watched: it has neither, and every other field is as it was. Renewed once, quietly. */
const beforeGrantFields = (was: Entry, cur: { fields: Record<string, string> }): boolean =>
  GRANT_FIELDS.every((k) => was.fields[k] === undefined) &&
  Object.keys(was.fields).every((k) => was.fields[k] === cur.fields[k])

const baselineFile = (home: string) => join(home, 'tripwire.json')
const markerFile = (home: string) => join(home, 'tripwire.writing')

const isEntry = (e: unknown): e is Entry => {
  const x = e as Entry | null
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.h === 'string' &&
    x.h.length > 0 &&
    Array.isArray(x.hist) &&
    typeof x.fields === 'object' &&
    x.fields !== null
  )
}

/** The baseline on disk. A missing, unreadable or empty file, or a key that is not whole, reads as no entry. */
function readBaseline(home: string): Baseline {
  const b = readJson(baselineFile(home))
  const out: Baseline = {}
  if (b && typeof b === 'object') {
    for (const which of ['config', 'devices'] as const) {
      const e = (b as Record<string, unknown>)[which]
      if (isEntry(e)) out[which] = e
    }
  }
  return out
}

/**
 * The tool rules the owner granted, one hash per rule (`granted_tools` in tripwire.json, a file no session may read or write). Only the
 * owner's own Always tap adds to it (`grantToolRules`); every recorded write of config.json only PRUNES it to the rules still in the
 * list (never adds), and the tripwire's renewal keeps it as it is. A launch applies a stored rule only when its hash is here, so an entry
 * put into config.json by anything else (a hand edit, an agent, a later write that carried it along) never applies, notice or not.
 */
const GRANTED = 'granted_tools'
type ToolKey = { tool: string; content: string; scope: string }
export const toolRuleHash = (e: ToolKey): string => fieldHash({ tool: e.tool, content: e.content, scope: e.scope })
function readGranted(home: string): string[] {
  const b = readJson(baselineFile(home))
  const g = b && typeof b === 'object' ? (b as Record<string, unknown>)[GRANTED] : undefined
  return Array.isArray(g) ? g.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
}
/** The `granted_tools` value to carry into a rewrite of tripwire.json, unchanged. */
const keepGranted = (home: string): Record<string, string[]> => {
  const g = readGranted(home)
  return g.length > 0 ? { [GRANTED]: g } : {}
}
/** The entries of `list` the owner granted (the rest are left out: that session asks). */
export function grantedToolEntries<T extends ToolKey>(home: string, list: readonly T[]): T[] {
  const granted = new Set(readGranted(home))
  return list.filter((e) => granted.has(toolRuleHash(e)))
}
/** The owner's Always tap: these rules, in this scope, are granted from now on. Called only after his signed tap was checked and stored. */
export function grantToolRules(home: string, entries: readonly ToolKey[]): void {
  const b = readJson(baselineFile(home))
  const base = b && typeof b === 'object' ? (b as Record<string, unknown>) : {}
  const granted = [...new Set([...readGranted(home), ...entries.map(toolRuleHash)])]
  writeJsonAtomic(baselineFile(home), { ...base, [GRANTED]: granted }, 0o600)
}
/** The grants pruned to the rules still in config.json (`raw`): a removed rule is no longer granted, and nothing new ever is. */
function prunedGranted(home: string, raw: unknown): Record<string, string[]> {
  const list = raw && typeof raw === 'object' ? (raw as { always_allow_tools?: unknown }).always_allow_tools : undefined
  const present = new Set(
    (Array.isArray(list) ? list : [])
      .filter((e): e is ToolKey => !!e && typeof e === 'object' && typeof (e as ToolKey).tool === 'string')
      .map((e) => toolRuleHash(e)),
  )
  const kept = readGranted(home).filter((h) => present.has(h))
  return kept.length > 0 ? { [GRANTED]: kept } : {}
}

/**
 * Runs a write the app makes itself. The marker goes first, so a check that runs in the middle waits; the new state is
 * recorded after (with the hashes it came through, so the bridge can tell a recorded change from a rewritten baseline),
 * so a check that runs later sees nothing unusual. `file` is the path being written.
 */
export function recordedWrite<T>(file: string, which: WatchedFile, write: () => T): T {
  const home = dirname(file)
  try {
    // a new file each time (fsutil.ts), never a write into the existing one: an older link to the marker goes stale
    writeFileAtomic(markerFile(home), String(Date.now()), 0o600)
  } catch {
    return write() // no home folder to record in (a test path); the write itself decides what to do
  }
  try {
    return write()
  } finally {
    try {
      const before = readBaseline(home)
      const prior = before[which]
      const now = securityState(home, which)
      const hist = prior && prior.h !== now.h ? [...prior.hist, prior.h].slice(-HISTORY) : (prior?.hist ?? [])
      // a write of config.json only ever prunes the grants (a removed rule is no longer granted); only grantToolRules adds
      const granted = which === 'config' ? prunedGranted(home, readJson(join(home, NAME.config))) : keepGranted(home)
      writeJsonAtomic(
        baselineFile(home),
        {
          ...before,
          [which]: { h: now.h, hist, fields: now.fields, ...(now.meta ? { meta: now.meta } : {}) },
          ...granted,
        },
        0o600,
      )
    } finally {
      rmSync(markerFile(home), { force: true })
    }
  }
}

const entryOf = (cur: ReturnType<typeof securityState>, hist: string[]): Entry => ({
  h: cur.h,
  hist,
  fields: cur.fields,
  ...(cur.meta ? { meta: cur.meta } : {}),
})

const WHAT_TO_DO = `If that wasn't you, revoke it in Settings › ${SETTINGS_PLACES.devices[0]}.`

/** One notice per device added, removed, revoked or given a new key. Label and id only, never a key. `said`: an add already told. */
function deviceNotices(was: Entry, now: Entry, said: (field: string) => boolean): string[] {
  const out: string[] = []
  const ids = [...new Set([...Object.keys(was.fields), ...Object.keys(now.fields)])].sort()
  for (const k of ids) {
    // Only a device's own field is a device. "(file)" stands for a devices.json that was missing or unreadable (the
    // baseline of a fresh install): the first pairing replaces it, and that is no device being removed.
    if (!k.startsWith('devices:') || was.fields[k] === now.fields[k]) continue
    const id = k.replace(/^devices:/, '')
    const nm = now.meta?.[id] ?? was.meta?.[id]
    const who = `'${nm?.n ?? '(unknown)'}' (${id})`
    if (was.fields[k] === undefined) {
      // no device came: this Mac was told that one it never knew is removed (the old Mac's own window, after a move)
      if (nm?.r && nm.n === label(id)) continue
      if (!said(k)) out.push(`A device was added: ${who}. ${WHAT_TO_DO}`)
    } else if (now.fields[k] === undefined) out.push(`A device was removed: ${who}. ${WHAT_TO_DO}`)
    else if (!was.meta?.[id]?.r && now.meta?.[id]?.r) out.push(`A device was revoked: ${who}.`)
    else out.push(`A device's key was changed: ${who}. ${WHAT_TO_DO}`)
  }
  return out
}

const RESET = 'tripwire state was reset outside the app'

/** The top-level fields that differ, by name only. For devices, how many entries were added, removed or changed. */
function describeChange(which: WatchedFile, was: Record<string, string>, now: Record<string, string>): string {
  const keys = [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()
  const diff = keys.filter((k) => was[k] !== now[k])
  if (diff.includes('(file)')) return 'the file is missing or unreadable'
  if (which === 'devices') {
    const added = diff.filter((k) => was[k] === undefined).length
    const removed = diff.filter((k) => now[k] === undefined).length
    const changed = diff.length - added - removed
    const parts = [
      added ? `${added} added` : '',
      removed ? `${removed} removed` : '',
      changed ? `${changed} changed (key or revoked)` : '',
    ].filter(Boolean)
    return `field devices: ${parts.join(', ')}`
  }
  return `fields: ${diff.join(', ')}`
}

type Timers = {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(t: unknown): void
}

export class Tripwire {
  private timer: unknown = null
  /** What this bridge last knew, for its whole life: a baseline rewritten on disk is compared against it. */
  private mem: Baseline | undefined
  /** How many checks in a row have found a marker. A real write lasts milliseconds, so a marker that stays is not one. */
  private markerRuns = 0
  /**
   * Devices this very process pinned after the owner's yes and has told him of (enrollment.ts), by field name, with the hash of the
   * pinned entry. In memory only: a file or the database could be written by the script this tripwire is there to catch.
   */
  private readonly announced = new Map<string, string>()

  /** The line about this new device is stored: the next check need not say it was added, if the entry is still exactly this one. */
  deviceAnnounced(id: string, jwk: unknown): void {
    this.announced.set(`devices:${id}`, fieldHash({ key: jwk ?? null, revoked: null }))
  }

  constructor(
    private readonly d: {
      home: string
      now: () => number
      /** One line in the main thread. */
      alert: (text: string) => Promise<void>
      clock?: Timers
    },
  ) {}

  /** Only a marker dated in the last 30 seconds (and not in the future) means the app is writing right now. */
  private appIsWriting(): boolean {
    const raw = readJson(markerFile(this.d.home))
    const t = typeof raw === 'number' ? raw : Number.NaN
    const age = this.d.now() - t
    const fresh = Number.isFinite(t) && age >= 0 && age < MARKER_FRESH_MS
    this.markerRuns = fresh ? this.markerRuns + 1 : 0
    return fresh && this.markerRuns === 1
  }

  async check(): Promise<void> {
    const { home } = this.d
    if (this.appIsWriting()) return // the app is writing right now; look again next time
    const disk = readBaseline(home)
    const known = this.mem ?? disk
    const alerts: string[] = []
    const next: Baseline = {}
    let rewrite = false
    for (const which of ['config', 'devices'] as const) {
      const cur = securityState(home, which)
      const was = known[which]
      const onDisk = disk[which]
      if (!was) {
        next[which] = entryOf(cur, []) // first sight: take the baseline, say nothing
        rewrite = true
        continue
      }
      if (!onDisk) {
        alerts.push(`${RESET} (the record of ${NAME[which]} is gone or damaged).`)
        rewrite = true
      }
      if (was.h !== cur.h) {
        // a change the CLI or bridge recorded left a baseline that agrees with the file and lists what it came from
        if (onDisk && onDisk.h === cur.h && onDisk.hist.includes(was.h)) {
          next[which] = onDisk
          // the app wrote this itself, but a script on this Mac can call the same store: every device change is told
          // compared with the hash of the file itself, never with what the baseline on disk claims
          const said = (k: string) => this.announced.has(k) && this.announced.get(k) === cur.fields[k]
          if (which === 'devices') alerts.push(...deviceNotices(was, onDisk, said))
        } else if (which === 'config' && beforeGrantFields(was, cur)) {
          next[which] = entryOf(cur, [...was.hist, was.h].slice(-HISTORY))
          rewrite = true
        } else {
          alerts.push(
            `${NAME[which]} was changed outside Talos (${describeChange(which, was.fields, cur.fields)}). If you did not do that, check your devices and settings now: run talos-app devices in Terminal, and look at the trust setting.`,
          )
          next[which] = entryOf(cur, [...was.hist, was.h].slice(-HISTORY))
          rewrite = true
        }
      } else if (onDisk && onDisk.h !== was.h) {
        alerts.push(`${RESET} (the record of ${NAME[which]} was rewritten).`)
        next[which] = entryOf(cur, was.hist)
        rewrite = true
      } else {
        next[which] = onDisk ?? entryOf(cur, was.hist)
      }
    }
    this.mem = next
    this.announced.clear() // this check saw every pin told of before it: nothing is left out later
    if (rewrite) writeJsonAtomic(baselineFile(home), { ...next, ...keepGranted(home) }, 0o600)
    for (const text of alerts) await this.d.alert(text)
  }

  start(): void {
    const clock = this.d.clock
    if (!clock) return
    const tick = () => {
      void this.check().catch(() => {})
      this.timer = clock.setTimeout(tick, EVERY_MS)
      ;(this.timer as { unref?: () => void } | null)?.unref?.()
    }
    tick()
  }

  stop(): void {
    if (this.timer) this.d.clock?.clearTimeout(this.timer)
    this.timer = null
  }
}
