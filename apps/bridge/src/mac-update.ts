// The bridge's half of "Update Mac" on the phone (#1672): it passes the owner's signed request to the Mac app through a file and reads
// back what the app says. It decides nothing: the app checks the signature itself (AutoUpdaterPhone.swift).
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AgentRequestProofT,
  MAC_UPDATE_DIR,
  MAC_UPDATE_REQUEST_FILE,
  MAC_UPDATE_STATUS_FILE,
  MAC_UPDATE_STATUS_MAX_BYTES,
  MAC_UPDATE_TEXT,
  type MacUpdateActionT,
  type MacUpdateBeatT,
  type MacUpdateOutcomeT,
  MacUpdateStatusFile,
} from '@talos-app/protocol'
import type { z } from 'zod'
import { desktopJsonPath, readDesktopSettings } from './app-managed.ts'
import { writeJsonAtomic } from './fsutil.ts'
import type { HistoryStore } from './history-store.ts'
import { compareSemver, feedDeps, loadReleases } from './release-feed.ts'
import { readSmallFile } from './small-file.ts'

/** The app writes the file at least every 30 s; older than this, it is not open and nothing is offered. */
const FRESH_MS = 120_000
/** While it prepares an update the app writes nothing for up to 20 minutes, and then it restarts. */
const UPDATING_FRESH_MS = 30 * 60_000

const requestPath = (home: string) => join(home, MAC_UPDATE_DIR, MAC_UPDATE_REQUEST_FILE)

export function writeMacUpdateRequest(
  home: string,
  r: { controlId: string; action: MacUpdateActionT; nowMs: number; proof: AgentRequestProofT },
): void {
  writeJsonAtomic(requestPath(home), {
    v: 1,
    control_id: r.controlId,
    action: r.action,
    ts: r.nowMs,
    proof: r.proof,
  })
}

/**
 * Takes this request back if nobody claimed it. False: the app has it, so it may still act on it, or a newer request is in its place,
 * which has its own answer coming.
 */
export function withdrawMacUpdateRequest(home: string, controlId: string): boolean {
  const f = readSmallFile(requestPath(home), 4096)
  if (f.kind !== 'data') return false
  try {
    if ((JSON.parse(f.text) as { control_id?: unknown }).control_id !== controlId) return false
    unlinkSync(requestPath(home))
    return true
  } catch {
    return false
  }
}

function readStatus(home: string): z.infer<typeof MacUpdateStatusFile> | null {
  const f = readSmallFile(join(home, MAC_UPDATE_DIR, MAC_UPDATE_STATUS_FILE), MAC_UPDATE_STATUS_MAX_BYTES)
  if (f.kind !== 'data') return null
  try {
    return MacUpdateStatusFile.parse(JSON.parse(f.text))
  } catch {
    return null
  }
}

/** For the health beat. An app that no longer writes is closed: it keeps its version and offers nothing. No file: a computer without the Mac app. */
export function macUpdateBeat(home: string, nowMs: number): MacUpdateBeatT | undefined {
  const s = readStatus(home)
  if (!s) return undefined
  const age = Math.abs(nowMs - s.at)
  if (age > (s.state === 'updating' ? UPDATING_FRESH_MS : FRESH_MS))
    return { installed: s.installed, state: 'none', closed: true }
  return {
    installed: s.installed,
    state: s.state,
    ...(s.version ? { version: s.version } : {}),
    ...(s.state === 'updating' && s.agent_ready && age <= FRESH_MS ? { agent_ready: true } : {}),
  }
}

const DAY_MS = 86_400_000
/** A Mac that keeps an older version this long while a newer one is out: its owner is told. */
const BEHIND_FOR_MS = 7 * DAY_MS
const BEHIND_KEY = 'mac_behind'
/**
 * What this computer remembers of an older version: since when, how long it was awake in that time, and since when an update has been
 * there to install. It starts over with every version the Mac moves to.
 */
type Behind = { installed: string; since: number; awake: number; ready?: number }
type Kv = Pick<HistoryStore, 'kvGet' | 'kvSet' | 'kvDelete'>

function readBehind(store: Kv): Behind | null {
  try {
    return JSON.parse(store.kvGet(BEHIND_KEY) ?? 'null')
  } catch {
    return null
  }
}
const keepBehind = (store: Kv, b: Behind) => store.kvSet(BEHIND_KEY, JSON.stringify(b))

/** False with automatic updates off (that Mac is older on purpose), or with an update address of its own (it follows other releases). */
export function macFollowsPublic(userHome: string): boolean {
  const s = readDesktopSettings(desktopJsonPath(userHome))
  return s?.autoUpdate === true && !s.ownUpdateFeed
}

/** `ms` more that the Mac was awake. Kept only while it is behind. */
export function noteMacAwake(store: Kv, ms: number): void {
  const b = readBehind(store)
  if (b) keepBehind(store, { ...b, awake: b.awake + ms })
}

/**
 * The version this Mac has been stuck on for a week while a newer public release was out, or null. A day of that week it was awake: one
 * that slept through it, its short wake-ups included, had no real chance to update.
 */
export async function macStuckOn(d: {
  home: string
  userHome: string
  now: () => number
  store: Kv
}): Promise<string | null> {
  const installed = macFollowsPublic(d.userHome) ? readStatus(d.home)?.installed : undefined
  const versions = installed && (await loadReleases(feedDeps(d, d.now))).versions
  const was = readBehind(d.store)
  const same = was?.installed === installed ? was : null
  // no list to be had: what the last look found still holds
  if (!installed || !(versions ? versions.some((v) => compareSemver(v, installed) > 0) : same)) {
    d.store.kvDelete(BEHIND_KEY)
    return null
  }
  const now = d.now()
  const b = { installed, awake: 0, ...same, since: Math.min(same?.since ?? now, now) }
  keepBehind(d.store, b)
  return now - b.since >= BEHIND_FOR_MS && b.awake >= DAY_MS ? installed : null
}

/**
 * An update is going in, or is downloaded and waits for its moment. Talos lets no wait of its own last longer than 6 hours before it tries
 * again, so after a day of waiting the Mac is stuck like any other and this is false.
 */
export function macUpdateOnItsWay(mac: MacUpdateBeatT, now: number, store: Kv): boolean {
  if (mac.state === 'updating') return true
  if (!['ready', 'waiting', 'held'].includes(mac.state)) return false
  const b = readBehind(store)
  if (b && !(b.ready !== undefined && b.ready <= now)) keepBehind(store, { ...b, ready: now })
  return now - (b?.ready ?? now) < DAY_MS
}

/** What the app did with this request; null while it has not said. An outcome this bridge does not know did nothing it can vouch for. */
export function macUpdateOutcome(home: string, controlId: string): MacUpdateOutcomeT | null {
  const asked = readStatus(home)?.asked
  if (asked?.control_id !== controlId) return null
  return Object.hasOwn(MAC_UPDATE_TEXT, asked.outcome) ? (asked.outcome as MacUpdateOutcomeT) : 'not_ready'
}
