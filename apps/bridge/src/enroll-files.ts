// The files that carry device enrollment between the CLI and the live bridge (spec 4.10), all under
// $TALOS_APP_HOME/enroll-pending/, written atomically with 0600:
//   <code_id>.json          {code, label, created_at, expires_at}     written by `talos-app enroll`
//                           {own_window_code, created_at, expires_at}  written by own-window.ts
//   <code_id>.confirm.json  {device_id, name, fingerprint, ...}       written by the live bridge on device.enrolled
//   <code_id>.answer.json   {yes, device_id}   written by the CLI after the y/N prompt; with `cancelled: true` when nobody answered
//                                             and the question was closed or replaced
//   <code_id>.again.json    {device_id, at}   written by the live bridge when a device it already pinned used the code, or when a
//                                             question is closed because its device got paired by another code: a waiting CLI
//                                             says so. It only picks words; it pins nothing.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JwkP256T } from '@talos-app/protocol'
import { readJsonFile, removeFile, writeJsonAtomic } from './fsutil.ts'

/** In the mark of the own-window way (`ownWindowUsed`): this Mac changed its server, and a click may connect its window there. */
export const PRESS = 'press'
/**
 * In the same mark, before a device's id: the server inside the Mac app lost its data (own-server.ts) and has to be told of that device
 * again. Only the very key this Mac already trusts gets in that way, and only after it signed for it (own-window.ts), so it takes no click.
 */
export const AGAIN = 'again '

/** What that mark (at `path`) says: the time of the first run, PRESS, AGAIN with a device, or the time of a later run and `again`. Empty when no run ever was. */
export function ownWindowMark(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

export const PENDING_KEEP_MS = 24 * 3600_000
export const CONFIRM_WAIT_MS = 10 * 60_000

/**
 * An own-window enrolment (the Mac pairing its setup window, no four words) keeps its code under its own name. That marks
 * it for the stricter check at the pin, and a bridge too old to make that check finds no code and pins nothing.
 */
export type PendingCode = { label?: string; created_at: string; expires_at: string } & (
  | { code: string; own_window_code?: never }
  | { own_window_code: string; code?: never }
)
export type ConfirmFile = {
  device_id: string
  name: string
  fingerprint: string[]
  pubkey_jwk: JwkP256T
  created_at: string
}
export type AgainFile = { device_id: string; at: string }
/** The CLI binds the answer to the device whose fingerprint the owner saw; the bridge pins only a matching `device_id`
 * (an answer without one is accepted only because a second enrollment on a code withdraws the confirm and answer).
 * An own-window yes also names the key it was given for, `pubkey_jwk`; no other answer has it.
 * `cancelled`: the question was closed, not answered. It pins nothing, and it is not the owner's no either. */
export type AnswerFile = {
  yes: boolean
  device_id?: string
  pubkey_jwk?: JwkP256T
  /** An own-window yes: the device this window was at the server's earlier port, for which it signed with that device's key. */
  was?: string
  cancelled?: true
}

const CODE_ID = /^[0-9a-f]{16}$/
export const validCodeId = (id: string) => CODE_ID.test(id)

export class EnrollFiles {
  constructor(readonly dir: string) {}

  private file(codeId: string, suffix = '') {
    if (!validCodeId(codeId)) throw new Error('invalid code_id')
    return join(this.dir, `${codeId}${suffix}.json`)
  }

  writePending(codeId: string, p: PendingCode) {
    writeJsonAtomic(this.file(codeId), p, 0o600)
  }
  readPending(codeId: string): PendingCode | undefined {
    return validCodeId(codeId) ? readJsonFile<PendingCode>(this.file(codeId)) : undefined
  }
  writeConfirm(codeId: string, c: ConfirmFile) {
    writeJsonAtomic(this.file(codeId, '.confirm'), c, 0o600)
  }
  readConfirm(codeId: string): ConfirmFile | undefined {
    return readJsonFile<ConfirmFile>(this.file(codeId, '.confirm'))
  }
  writeAnswer(codeId: string, a: AnswerFile) {
    writeJsonAtomic(this.file(codeId, '.answer'), a, 0o600)
  }
  readAnswer(codeId: string): AnswerFile | undefined {
    const a = readJsonFile<AnswerFile>(this.file(codeId, '.answer'))
    return a && typeof a.yes === 'boolean' ? a : undefined
  }
  writeAgain(codeId: string, a: AgainFile) {
    writeJsonAtomic(this.file(codeId, '.again'), a, 0o600)
  }
  readAgain(codeId: string): AgainFile | undefined {
    const a = readJsonFile<AgainFile>(this.file(codeId, '.again'))
    return a && typeof a.device_id === 'string' ? a : undefined
  }
  /** Removes the `.again` notes no waiting CLI can still want (a code is waited on for ten minutes). */
  sweepAgain(now: number) {
    for (const codeId of this.idsOf(/^([0-9a-f]{16})\.again\.json$/)) {
      const at = Date.parse(this.readAgain(codeId)?.at ?? '')
      if (!(Math.abs(now - at) <= PENDING_KEEP_MS)) removeFile(this.file(codeId, '.again'))
    }
  }
  removeAll(codeId: string) {
    for (const s of ['', '.confirm', '.answer']) removeFile(this.file(codeId, s))
  }

  /**
   * The program that made this code was cancelled or ended, or its time ran out. An answer already given stands. An open question is
   * marked cancelled, so the live bridge closes it (a paired device keeps its place: nobody said no to it). Otherwise only the code's
   * own file goes: the bridge may be writing the question for a device that came this very moment, and a question left without its code
   * (`orphans`) is how the bridge knows to refuse it.
   */
  cancel(codeId: string) {
    if (this.readAnswer(codeId)) return
    const c = this.readConfirm(codeId)
    try {
      if (c) return this.writeAnswer(codeId, { yes: false, device_id: c.device_id, cancelled: true })
    } catch {
      // a cancel that cannot be written (a full disk): without its code the question is refused just the same
    }
    removeFile(this.file(codeId))
  }

  /** Code ids with a question or an answer but no code file: the code is gone, so nothing may be pinned from them. */
  orphans(): string[] {
    try {
      const ids = readdirSync(this.dir).map((f) => /^([0-9a-f]{16})\.(?:confirm|answer)\.json$/.exec(f)?.[1])
      return [...new Set(ids)].filter((id): id is string => id !== undefined && !existsSync(this.file(id)))
    } catch {
      return []
    }
  }

  /** Every code id that has a pending file. */
  codeIds(): string[] {
    return this.idsOf(/^([0-9a-f]{16})\.json$/)
  }

  private idsOf(name: RegExp): string[] {
    try {
      return readdirSync(this.dir)
        .map((f) => name.exec(f)?.[1])
        .filter((x): x is string => Boolean(x))
    } catch {
      return []
    }
  }

  /**
   * Code ids that have a confirm file but no answer yet (what `enroll --confirm` prompts for). Never an own-window one:
   * only the program that made it answers it.
   */
  awaitingAnswer(): string[] {
    return this.codeIds().filter(
      (id) => this.readConfirm(id) && !this.readAnswer(id) && this.readPending(id)?.own_window_code === undefined,
    )
  }
}
