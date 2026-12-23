// The undo card: "Undo to here" on an owner message shows a card of kind 'undo', risk high, made and acted
// on by the bridge. It says what comes back, that ignored files (like .env) aren't restored, that a git point is the
// whole repository, and lists in an editable box every new file that would be deleted: only what is still in that box
// when the owner approves goes. The card binds the message and the exact point (UndoCardPayload); on approval the bridge
// checks the point is still that one and in the card's thread, then restores (undo-to.ts). A relay or app without
// undo/1 gets no card. Inbound answers it in inbound-cards.ts, before the catch-all bridge-card branch.
import {
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  clipUnits,
  newId,
  payloadHash,
  threadSessionMode,
  UNDO,
  UNDO_FEATURE,
  UndoCardPayload,
  type UndoCardPayloadT,
  validateCard,
} from '@talos-app/protocol'
import { passBridgeCard } from '../always-allow.ts'
import type { LedgerRow } from '../cards-ledger.ts'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { say } from '../owner-words.ts'
import { assertFrameFits } from '../transport.ts'
import { firstWords } from '../worker/handoff.ts'
import { overlaps, refreshSchedules, sessionActivity, sessionsInFolder } from './busy.ts'
import { otherWriters, sharedFolderLine } from './isolation.ts'
import { hasBadBytes, showName } from './names.ts'
import { isPkg, lineName, notUndone, pkgCount, wholeNames } from './not-undone.ts'
import { type UndoPointRow, UndoPoints } from './points.ts'
import { planRestore, type RestoreSeams, UNDO_DELETES } from './restore.ts'
import { NAMES_DIFFER } from './snapshot.ts'
import { BEFORE_SWITCH, UNDO_OFF_TEXT, undoSince } from './switch.ts'
import { undoTo } from './undo-to.ts'

/** What a second undo is told while one runs. The web shows it as it is; it never matches on the words. */
export const UNDO_RUNNING = 'An undo is already running here. It will finish first.'
export const UNDO_CARD_EXPIRY_MS = 60 * 60_000
/** Paths shown per list in the body; the delete box holds every new file that fits in a field. */
const LIST_SHOWN = 40
/** Names shown of the files left in place; the rest are counted. */
const LEFT_SHOWN = 20
/** A shown name longer than this is cut: the lists stay readable and inside the body's limit. */
const NAME_SHOWN = 150
const FIELD_MAX = 19_000

/** `passed`: approved without a card (the owner always allows undos); the app never got a card, so it has no card id. */
export type ProposeResult = { ok: true; cardId: string; passed?: true } | { ok: false; why: string }

const NOT_READY: Record<string, string> = {
  not_saved: 'No undo point was saved for this message.',
  too_large: 'This folder was too large to save an undo point for.',
}

export class UndoCards {
  private relayFeatures: readonly string[] = []
  /**
   * Undos under way in this process right now, by card id (or a one-off key while a request is being turned into one): the
   * folder and thread each one works on. Recovery leaves the cards in it alone, and a second undo for the same thread or an
   * overlapping folder is refused while any is here. Every way out of an undo removes its entry, in a finally.
   */
  private readonly running = new Map<string, { root: string; thread: string }>()
  /** Test seam: how a restore judges birth times (restore.ts). */
  seams: RestoreSeams = {}

  constructor(private readonly ctx: BridgeContext) {}

  setRelayFeatures(features: readonly string[]): void {
    this.relayFeatures = features
  }

  private pointsOf?: { db: unknown; points: UndoPoints }

  /** One handle per database: building one runs the schema and its checks, too much to repeat for every frame. */
  private points(): UndoPoints {
    const db = this.ctx.store.db
    if (this.pointsOf?.db !== db) this.pointsOf = { db, points: new UndoPoints(db) }
    return this.pointsOf.points
  }

  /** Shows the undo card for one owner message's point. */
  async propose(messageId: string, onPassed?: () => void | Promise<void>): Promise<ProposeResult> {
    if (!UNDO.on) return { ok: false, why: UNDO_OFF_TEXT }
    if (!this.relayFeatures.includes(UNDO_FEATURE))
      return { ok: false, why: 'The relay and the app need updating before they can show an undo card.' }
    const row = this.points().get(messageId)
    if (!row) return { ok: false, why: 'This message has no undo point.' }
    if (row.created_at < undoSince(this.ctx.store)) return { ok: false, why: BEFORE_SWITCH }
    if (row.state !== 'ready')
      return {
        ok: false,
        why:
          row.why === NAMES_DIFFER
            ? "No undo point was saved for this message: its copy could not keep the folder's file names apart (for example names that differ only in case, like A.txt and a.txt), so it could not be trusted."
            : row.why
              ? `No undo point was saved for this message: ${row.why}.`
              : (NOT_READY[row.state] ?? 'This message has no undo point.'),
      }
    // a second tap (a new request, a new control id) while a restore runs must not queue another behind it. This check and
    // the mark below have no await between them, so two requests can never both pass; the mark covers the whole request,
    // a passed undo's restore included, and goes in the finally
    if (this.undoRunning(row.root, row.thread_id)) return { ok: false, why: UNDO_RUNNING }
    const hold = `propose:${newId('c')}`
    this.running.set(hold, { root: row.root, thread: row.thread_id })
    try {
      return await this.proposeHeld(messageId, row, onPassed)
    } finally {
      this.running.delete(hold)
    }
  }

  /** Whether an undo for this message would be refused as a second one: the inbound queue answers it ahead of the lane. */
  undoRunningFor(messageId: string): boolean {
    const row = this.points().get(messageId)
    return !!row && this.undoRunning(row.root, row.thread_id)
  }

  /** Is an undo under way for this thread, or in a folder that overlaps `root`? */
  private undoRunning(root: string, thread: string): boolean {
    for (const r of this.running.values()) if (r.thread === thread || overlaps(r.root, root)) return true
    return !!this.ctx.undo?.restoring.isActive(root)
  }

  private async proposeHeld(
    messageId: string,
    row: UndoPointRow,
    onPassed?: () => void | Promise<void>,
  ): Promise<ProposeResult> {
    const { ctx } = this
    await refreshSchedules(ctx)
    const activity = sessionActivity(ctx, row.root, row.thread_id)
    if (activity.state === 'busy') return { ok: false, why: activity.why }
    const plan = await planRestore(this.points().withLaterIgnored(row), { ...this.seams, undoDir: ctx.paths.undo })
    if (!plan.ok) return { ok: false, why: plan.why }
    if (
      !plan.rewrite.length &&
      !plan.recreate.length &&
      !plan.extra.length &&
      !plan.blocked.length &&
      !plan.unreadable.length
    ) {
      // what the point never held was not compared, so with any of it here nothing is said to match, whatever else is told
      const rest = notUndone(plan, 400)
      const matches = (files: string) =>
        rest ? `the files this undo point holds already match. ${rest}` : `${files} already match.`
      // new files that Talos may not remove here are not "nothing happened": say what the turn did, and why they stay
      if (plan.noDeletes && plan.leftInPlace.length) {
        const n = plan.leftInPlace.length
        if (plan.noDeletes.why === 'off')
          return {
            ok: false,
            why: `Nothing to put back: ${matches('the files')} ${n} new ${n === 1 ? 'file stays' : 'files stay'}: ${UNDO_KEEPS}`,
          }
        return {
          ok: false,
          why: `Nothing to put back: ${matches('the tracked files')} ${n} untracked ${n === 1 ? 'file' : 'files'} here may be new, but Talos can't be sure (${noDeletesReason(plan.noDeletes)}), so it leaves them.`,
        }
      }
      return { ok: false, why: `Nothing to ${rest ? 'put back' : 'undo'}: ${matches('the files')}` }
    }
    const now = ctx.clock.now()
    const words = firstWords(ctx.store.getMessage(messageId)?.text ?? '', 8) || 'this message'
    // a name with a line break in it cannot be one line of the box: it is kept, never offered. Nor is a name that is not
    // valid UTF-8: its text in the box could not be matched back to its bytes
    const deletable = fitLines(
      plan.extra.filter((p) => !/[\r\n]/.test(p) && !hasBadBytes(p)),
      FIELD_MAX,
    )
    const list = (title: string, paths: string[], shown = LIST_SHOWN) =>
      paths.length
        ? `${title} (${paths.length}):\n${paths
            .slice(0, shown)
            .map((s) => showName(s))
            .map((p) => `  ${p.length > NAME_SHOWN ? `${clipUnits(p, NAME_SHOWN)}…` : p}`)
            .join('\n')}${paths.length > shown ? `\n  and ${paths.length - shown} more` : ''}`
        : ''
    // other sessions that can write in this folder lose their edits too: say who could (never which files)
    const cfg = ctx.config.config
    const sharedLine = sharedFolderLine(
      otherWriters(
        sessionsInFolder(ctx, row.root, row.thread_id),
        row.thread_id,
        threadSessionMode(cfg, row.thread_id) === 'dedicated',
      ),
      new Map(cfg.threads.map((t) => [t.id, t.name])),
    )
    // why nothing is deleted goes above everything that can be long: the app folds a long body
    const first =
      plan.noDeletes?.why === 'not_saved_all' || plan.noDeletes?.why === 'old_point' || plan.noDeletes?.why === 'off'
    const body = [
      "Puts the files back the way they were before this message's turn. The chat is not rewound.",
      first ? noDeletesLine(plan.noDeletes) : '',
      activity.state === 'unknown'
        ? "Talos can't tell whether this session is working right now. If it is, stop it before you approve."
        : '',
      plan.kind === 'git'
        ? `This undoes the whole repository at ${plan.root}, not only this session's folder: every edit made there since then goes back, whoever made it${plan.nested?.length || plan.nestedUnknown ? ', except in a Git repository of its own inside it' : ''}.`
        : `This undoes the folder ${plan.root}.`,
      sharedLine,
      // every explanation comes before the lists, so a long list can never push one past the body's limit
      first ? '' : noDeletesLine(plan.noDeletes),
      plan.warning && plan.extra.length
        ? "This folder has too many ignored files for Talos to track them all, so it can't be sure every new file below is really new. Look over the Delete list before you approve."
        : '',
      plan.extra.length
        ? `New since then (${plan.extra.length}): the ones left in the Delete box are deleted; take a line out to keep that file.${
            deletable.length < plan.extra.length
              ? ` ${plan.extra.length - deletable.length} more did not fit in the box and are kept.`
              : ''
          }`
        : '',
      list(
        'Not undone: a Git repository of its own inside this folder. Any change in it stays',
        (plan.nested ?? []).map(lineName),
        LEFT_SHOWN,
      ),
      plan.nestedUnknown ? notUndone({ nestedUnknown: true }, 0) : '',
      notSavedBlock(plan.notSaved ?? [], list),
      list('Comes back as it was', plan.rewrite),
      list('Comes back (deleted since)', plan.recreate),
      list("Can't come back: something new is in the way", plan.blocked),
      list("Left as they are: a folder Talos can't read is in the way, so nothing in it is touched", plan.unreadable),
      // read-only: a file not proved new never gets a Delete box; the owner deletes it by hand if it should go
      plan.noDeletes
        ? list('Left in place: new since this turn', plan.leftInPlace, LEFT_SHOWN)
        : list('Left in place (they were there before)', plan.leftInPlace, LEFT_SHOWN),
    ]
      .filter(Boolean)
      .join('\n\n')
    const payload: UndoCardPayloadT = {
      v: 1,
      message_id: messageId as UndoCardPayloadT['message_id'],
      kind: row.kind,
      root: row.root,
      ...(row.commit_id ? { commit_id: row.commit_id } : {}),
      ...(row.path ? { path: row.path } : {}),
      created_at: row.created_at,
    }
    const parsed = Card.safeParse({
      id: newId('c'),
      thread_id: row.thread_id,
      kind: 'undo',
      title: clipUnits(`Undo files to "${words}"`, 120),
      summary: `${plan.rewrite.length + plan.recreate.length} files come back, ${deletable.length} new files deleted`,
      destination: [{ label: 'Folder', value: clipUnits(plan.root, 500) }],
      body: clipUnits(body, 20_000),
      body_format: 'plain',
      fields: deletable.length
        ? [
            {
              key: 'delete',
              label: 'Delete these new files',
              value: deletable.join('\n'),
              editable: true,
              multiline: true,
            },
          ]
        : [],
      attachments: [],
      // a copy point saved the whole folder, ignored files included; a git point leaves ignored files alone
      warning:
        plan.kind === 'copy'
          ? say({
              mac: 'Rewrites files on your Mac; the saved copy includes ignored files (like .env), so they are restored too.',
              linux:
                'Rewrites files on your computer; the saved copy includes ignored files (like .env), so they are restored too.',
            })
          : say({
              mac: "Rewrites files on your Mac; ignored files (like .env) aren't restored.",
              linux: "Rewrites files on your computer; ignored files (like .env) aren't restored.",
            }),
      primary_label: 'Undo files',
      kill_label: 'Keep files',
      allow_edit: deletable.length > 0,
      allow_revise: false,
      risk: 'high',
      origin: 'chat',
      payload,
      payload_hash: `sha256:${'0'.repeat(64)}`,
      state: 'pending',
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + UNDO_CARD_EXPIRY_MS).toISOString(),
    })
    if (!parsed.success) return { ok: false, why: `The card could not be drawn: ${parsed.error.issues[0]?.message}` }
    const card: CardT = parsed.data
    const issues = validateCard(card)
    if (issues.length) return { ok: false, why: `The card could not be drawn: ${issues.join(', ')}` }
    card.payload_hash = payloadHash(bindingFrom(card))
    try {
      assertFrameFits(cardCreateFrame(now, card))
    } catch (e) {
      return { ok: false, why: (e as Error).message }
    }
    ctx.ledger.create(card, 'bridge')
    // "Always allow undos": the standing yes is applied as his tap would be, with no card shown. Never when the restore would
    // delete files (the Delete box is the owner's to read) or when Talos can't tell whether the session is working: those keep
    // the card, which says so.
    if (
      deletable.length === 0 &&
      plan.unreadable.length === 0 &&
      activity.state === 'idle' &&
      (await passBridgeCard(ctx, card, async (r, approved) => {
        // the app is told BEFORE the restore runs (a long one would outlast its wait), and the request's result is recorded then,
        // so a replay of the request after a restart finds it and never starts a second restore
        await onPassed?.()
        return this.onResolved(r, 'primary', approved, card.id)
      }))
    )
      return { ok: true, cardId: card.id, passed: true }
    try {
      await ctx.transport.sendDurable(cardCreateFrame(now, card))
    } catch (e) {
      ctx.ledger.expire(card.id)
      ctx.expiry?.cancel(card.id)
      return { ok: false, why: `The card could not be sent to the app: ${(e as Error).message}` }
    }
    ctx.expiry?.sync()
    return { ok: true, cardId: card.id }
  }

  /** The owner's answer. Only Undo files does anything; it restores what the APPROVED binding names, nothing else. */
  async onResolved(row: LedgerRow, action: 'primary' | 'kill' | 'revise', approved: CardBinding, cardId: string) {
    if (action !== 'primary') return
    if (!UNDO.on) return this.end(cardId, false, UNDO_OFF_TEXT) // a card from before the switch: it closes, saying so
    const payload = UndoCardPayload.safeParse(approved.payload)
    if (!payload.success) return this.end(cardId, false, 'The card could not be read. Nothing was changed.')
    const point = this.points().get(payload.data.message_id)
    const old = point && point.created_at < undoSince(this.ctx.store) ? BEFORE_SWITCH : undefined
    const why = old ?? mismatch(point, payload.data, row.thread_id)
    if (why) {
      this.ctx.log.security('undo card refused at apply', { card: cardId, why })
      return this.end(cardId, false, `${why} Nothing was changed.`)
    }
    const box = approved.fields.find((f) => f.key === 'delete')?.value ?? ''
    // exact names only: a line is not trimmed, so " x" never deletes x (restore deletes only exact new-file names)
    const deletes = box
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter(Boolean)
    this.running.set(cardId, { root: payload.data.root, thread: row.thread_id })
    let done: Awaited<ReturnType<typeof undoTo>>
    try {
      await refreshSchedules(this.ctx) // a background job that started since the card was shown
      done = await undoTo(this.ctx, {
        messageId: payload.data.message_id,
        deletes,
        seams: this.seams,
        // again with the restore's turn: the session may have started working since the card was shown
        check: (now) => {
          const activity = sessionActivity(this.ctx, now?.root ?? payload.data.root, row.thread_id)
          return activity.state === 'busy' ? activity.why : mismatch(now, payload.data, row.thread_id)
        },
      })
    } finally {
      this.running.delete(cardId)
    }
    // "nothing was changed" only when no file was written: a restore that stopped partway says so itself
    if (!done.ok) {
      if (!done.partial) return this.end(cardId, false, `${done.why} Nothing was changed.`)
      // the list fits in what the 500-character result leaves after the reason, whole names only
      const may = done.mayHaveChanged ?? []
      const room = 480 - done.why.length - ' These may have changed: '.length
      const shown: string[] = []
      for (const p of may) {
        if (shown.join(', ').length + showName(p).length + 2 > room - 20) break
        shown.push(showName(p))
      }
      const more = may.length > shown.length ? ` and ${may.length - shown.length} more` : ''
      const listed = !may.length
        ? ''
        : shown.length
          ? ` These may have changed: ${shown.join(', ')}${more}.`
          : ` ${may.length} files may have changed.`
      return this.end(cardId, false, `${done.why}${listed}`)
    }
    // a card from before the switch had a Delete box: say that its names were not deleted
    const asked = deletes.length && !UNDO_DELETES.on ? ` New files stay: ${UNDO_KEEPS}` : ''
    const moved = done.rewritten.length + done.recreated.length
    const left = done.blocked.length + done.unreadable.length + done.failed.length + done.notDeleted.length
    // a file that could not be copied back is untouched, and a new file that could not be deleted stays: say which of
    // the two, so the card never reads as if either had been done
    const names = (paths: string[]) => wholeNames(paths, 200)
    const notBack = `${done.unreadable.length ? ` Folder Talos can't read, left as it is: ${names(done.unreadable)}.` : ''}${done.failed.length ? ` Not put back: ${names(done.failed)}.` : ''}${done.notDeleted.length ? ` Not deleted: ${names(done.notDeleted)}.` : ''}`
    // short lists: the whole result is cut at 500 characters
    const rest = notUndone(done, 120)
    return this.end(
      cardId,
      true,
      `${moved} ${moved === 1 ? 'file' : 'files'} back, ${done.deleted.length} deleted${left ? `, ${left} left as they are` : ''}.${asked}${rest ? ` ${rest}` : ''}${notBack}`,
    )
  }

  /**
   * A restart between the owner's approval and `end()` leaves an undo card on `resolved` with nobody to finish it. Once
   * per process: say what may be true, never "working on it" for good.
   */
  async recover() {
    for (const row of this.ctx.ledger.list('resolved')) {
      if (row.actor !== 'bridge' || row.binding.kind !== 'undo' || row.resolution?.action !== 'primary') continue
      if (this.running.has(row.id)) continue
      await this.end(row.id, false, 'The bridge restarted during the undo. Some files may be back: check the folder.')
    }
  }

  private async end(cardId: string, ok: boolean, text: string) {
    const { ctx } = this
    if (!ctx.ledger.finish(cardId, ok)) return // ended by someone else meanwhile: say nothing more
    const passed = ctx.ledger.get(cardId)
    if (passed?.resolution?.by === 'always_allow') {
      // passed by the grant, so no app ever got this card (the ledger says so, which a restart does not lose): the result is a
      // line in the thread, never a card.update for a card nobody has
      await postSystemNotice(ctx, `Undo ${ok ? 'done' : 'failed'}: ${clipUnits(text, 500)}`, {
        thread: threadRef(ctx, passed.thread_id),
        silent: ok,
      }).catch((e) => ctx.log.warn('undo result not posted', { error: (e as Error).message }))
      return
    }
    await ctx.transport
      .sendDurable(
        cardUpdateFrame(ctx.clock.now(), {
          card_id: cardId,
          state: ok ? 'done' : 'failed',
          result: { ok, text: clipUnits(text, 500), at: new Date(ctx.clock.now()).toISOString() },
        }),
      )
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }
}

/** Why the bound point is not the one to restore now, or undefined when it is. */
function mismatch(point: UndoPointRow | undefined, p: UndoCardPayloadT, cardThread: string): string | undefined {
  if (point?.state !== 'ready') return 'That undo point is gone.'
  if (point.thread_id !== cardThread) return "That undo point is not this thread's."
  const same =
    point.kind === p.kind &&
    point.root === p.root &&
    (point.commit_id ?? undefined) === p.commit_id &&
    (point.path ?? undefined) === p.path &&
    point.created_at === p.created_at
  return same ? undefined : 'That undo point has changed since the card was made.'
}

/** Why the Delete box is empty, in the owner's words: nothing is offered for deletion unless it is provably new. */
/**
 * The files a point left out (a second name for a file elsewhere, or one that did not pass the read checks). Packages an
 * installer put under a node_modules folder are often hard links into a shared store and can be thousands, so they are one
 * line after the owner's own names; leaving them out stays the rule for every folder, node_modules included.
 */
export function notSavedBlock(
  paths: string[],
  list: (title: string, paths: string[], shown?: number) => string,
): string {
  const title =
    'Not saved (a second name for a file elsewhere, or a file Talos could not check; it does not read these), so left as it is'
  const own = paths.filter((p) => !isPkg(p))
  const pkgs = paths.length - own.length
  const line = pkgs ? `${pkgCount(pkgs)} (installed packages, put back by an install)` : ''
  if (!pkgs) return list(title, own, LEFT_SHOWN)
  if (!own.length) return `${title} (${paths.length}):\n  ${line}`
  return `${list(title, own, LEFT_SHOWN).replace(` (${own.length}):`, ` (${paths.length}):`)}\n  ${line}`
}

const UNDO_KEEPS = "undo doesn't delete files for now."

function noDeletesLine(n: { why: string; example?: string; fs?: string } | undefined): string {
  if (!n) return ''
  if (n.why === 'off') return "Undo doesn't delete files for now. New files stay."
  if (n.why === 'not_saved_all') return "Talos couldn't save every file, so it won't delete any. New files stay."
  if (n.why === 'old_point') return "This undo point was made before an update, so Talos won't delete any files."
  if (n.why === 'ignored_gone')
    return `Some ignored files from before this message are gone or changed (for example ${n.example}), so nothing will be deleted. Check the new files by hand.`
  if (n.why === 'incomplete')
    return 'This folder had too many ignored files for Talos to track, so nothing will be deleted; new files are listed as left in place.'
  if (n.why === 'fs_unproven' && n.fs === 'unknown')
    return "Talos can't tell which file system this folder is on, so none of the new files will be deleted; they're listed as left in place."
  if (n.why === 'fs_unproven')
    return `This folder is on a file system (${n.fs}) Talos can't prove new files on, so none will be deleted; they're listed as left in place.`
  if (n.why === 'unprovable')
    return "Talos can't prove which files here are new, so none will be deleted; they're listed as left in place."
  return 'Talos has no full record of what was here before this message, so nothing will be deleted; new files are listed as left in place.'
}

/** The same reasons as noDeletesLine, as a clause for a sentence of its own. */
function noDeletesReason(n: { why: string; example?: string; fs?: string }): string {
  if (n.why === 'off') return UNDO_KEEPS.slice(0, -1)
  if (n.why === 'not_saved_all') return "Talos couldn't save every file"
  if (n.why === 'old_point') return 'this undo point was made before an update'
  if (n.why === 'ignored_gone')
    return `some ignored files from before this message are gone or changed, for example ${n.example}`
  if (n.why === 'incomplete') return 'this folder had too many ignored files for Talos to track'
  if (n.why === 'fs_unproven' && n.fs === 'unknown') return "Talos can't tell which file system this folder is on"
  if (n.why === 'fs_unproven') return `this folder is on a file system (${n.fs}) Talos can't prove new files on`
  if (n.why === 'unprovable') return "Talos can't prove which files here are new"
  return 'Talos has no full record of what was here before this message'
}

/** As many lines as fit in `max` characters, joined by newlines. */
function fitLines(lines: string[], max: number): string[] {
  const out: string[] = []
  let size = 0
  for (const l of lines) {
    if (size + l.length + 1 > max) break
    out.push(l)
    size += l.length + 1
  }
  return out
}
