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
import { writeJsonAtomic } from './fsutil.ts'
import { readSmallFile } from './small-file.ts'

/** The app writes the file at least every 30 s; older than this, it is not running and nothing is offered. */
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

/** For the health beat. An app that no longer writes keeps its version and offers nothing. No file: a computer without the Mac app. */
export function macUpdateBeat(home: string, nowMs: number): MacUpdateBeatT | undefined {
  const s = readStatus(home)
  if (!s) return undefined
  const age = Math.abs(nowMs - s.at)
  if (age > (s.state === 'updating' ? UPDATING_FRESH_MS : FRESH_MS)) return { installed: s.installed, state: 'none' }
  return { installed: s.installed, state: s.state, ...(s.version ? { version: s.version } : {}) }
}

/** What the app did with this request; null while it has not said. An outcome this bridge does not know did nothing it can vouch for. */
export function macUpdateOutcome(home: string, controlId: string): MacUpdateOutcomeT | null {
  const asked = readStatus(home)?.asked
  if (asked?.control_id !== controlId) return null
  return Object.hasOwn(MAC_UPDATE_TEXT, asked.outcome) ? (asked.outcome as MacUpdateOutcomeT) : 'not_ready'
}
