// The one check every key Talos sends to a pane makes first (tmux-host.ts keysRefused): an ALLOWLIST in both directions, decided
// from what Claude Code draws now (Fable's rounds 1 to 3 on the usage-limit port). The sender states what it means to press,
// and the live screen must be exactly that; anything else gets no key, and the next look decides again.
//
// - {type:'box'}: typing Talos's line into Claude's own input box, or the Enter or Backspaces for that line. Allowed only when the
//   box is positively live: Claude's exact frame (a solid rule, the cursor row, a solid rule) is the last frame on the pane, it is
//   EMPTY (`holds:'empty'`, no draft and no placeholder taken for one: the coloured capture decides, draftPresent) or holds exactly
//   Talos's line drawn as Claude Code draws typed text (`holds:'ours'`, exactBoxText), and every row under it is one of the status
//   rows Claude Code draws there (box-frame.ts, from the real captures). A menu, under the box or between rules that look like it, is never one of those rows, so it is never typed into,
//   whatever its shape. Rows in the transcript above never count. (Whether Claude Code keeps the box under a menu is not known;
//   it does not matter: an Enter goes only when the box holds exactly Talos's line, which text sent to a focused menu never does.)
// - {type:'dialog', kind}: a key for one of the screens Talos answers. Allowed only when THAT kind's own exact reader matches the
//   live region (below the last solid rule, or the whole pane when there is none, as the start screens are drawn): the exact option
//   reader (readDialog, the one first-start answers by) for folder trust, MCP consent and the bypass disclaimer, first-start's reader for the theme, the
//   security notes and the dev-channels warning; for the account-switch question (issue 1288) its own reader, and for the screen that follows its
//   answer the loose confirm reader (a Select with exactly one `Continue` row), and only on the pane whose row-4 Enter just went (a record of
//   this process, good for 4 s and one key), when the screen names one of that question's accounts or says "account". A phrase on screen never names anything by itself.
// - {type:'pane', kind, bound}: the one key of an owner's tap on the card of a tool permission, the agent's question or the
//   usage-limit menu (pane-select.ts). Allowed only while the screen, read whole, is the one the card was made for (`bound`); for
//   a number key, only the number of a row the card has a button for (never a standing grant, never into a question's text
//   field); with no number it is the usage-limit menu's Escape, the only key that menu ever gets.
// - And, independently, never any other key while Claude Code's usage-limit menu is anywhere on the pane (usage-limit.ts), nor
//   when the pane cannot be read, nor with no intent stated.
import { type DialogKeyKind, WORKER_POINTER_TEXT } from '@talos-app/protocol'
import { boxAtColumn0, exactBoxText, freshUnderBox, strangeRowUnder } from './box-frame.ts'
import { confirmNamesAccount, detectPrompt, readAccountConfirm, readDialog } from './dialog-reader.ts'
import { firstStartScreen } from './first-start.ts'
import { buttonNumbers, readPaneSelect, takesDigits } from './pane-select.ts'
import { type AccountPair, draftPresent, inputBox, isFrameRule, liveDialog, stripEscapes } from './screen.ts'
import { isUsageLimit } from './usage-limit.ts'

/**
 * The key a pane card's tap presses: the number drawn on a row of a tool permission or a question, or Escape on the usage-limit
 * menu. `bound` is the screen the card was made for (PaneScreen.bound).
 */
export type PaneKey =
  | { type: 'pane'; kind: 'tool_permission' | 'agent_question'; bound: string; number: number }
  | { type: 'pane'; kind: 'usage_limit'; bound: string }

/** What the sender means to press: the screen must be exactly this. */
export type KeyIntent = { type: 'box'; holds: 'empty' | 'ours' } | { type: 'dialog'; kind: DialogKeyKind } | PaneKey

/** Why a key was refused, for the audit: a short code, and the row under the box that is not a status row when that was it. */
export type KeyRefusal = { why: string; row?: string }

/** Pane text as the audit keeps it: no control or format characters (bidi marks, zero-width), at most 120 code points. */
export function auditRow(row: string): string {
  // control and format characters, lone surrogates (\p{Cs} matches only an unpaired one here), and the line and paragraph
  // separators, which would break the audit's one line per event (Fable R6-3)
  return [...row.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '').trim()].slice(0, 120).join('')
}

/** The first row of the live region: the last solid rule, or the top when there is none. */
function regionStart(rows: string[]): number {
  for (let i = rows.length - 1; i >= 0; i--) if (isFrameRule(rows[i] as string)) return i
  return 0
}

/**
 * Status-row parts not yet known, by shape, each said once per supervisor run: `status_part_unknown` for one a key was allowed
 * under (an update notice's open wording among them, #2429), `status_part_refused` for one whose shape refused the key (capture it
 * and add it).
 */
export type ShapeNote = { event: 'status_part_unknown' | 'status_part_refused'; shape: string }
const shapesSaid = new Set<string>()
const shapesToSay: ShapeNote[] = []
/** The shapes not yet audited, taken once. */
export const takeUnknownShapes = (): ShapeNote[] => shapesToSay.splice(0)
function note(event: ShapeNote['event'], shapes: readonly string[]): void {
  for (const shape of shapes)
    if (!shapesSaid.has(`${event} ${shape}`)) {
      shapesSaid.add(`${event} ${shape}`)
      shapesToSay.push({ event, shape })
    }
}
/** A key allowed: the unknown parts it was allowed under are noted (only then: a refused key says its own why). */
function allowed(notes: { unknown: string[] }): null {
  note('status_part_unknown', notes.unknown)
  return null
}

/** A dialog or select is drawn on `rows` (`login_expired` is the sign-in hint under a live box, not a select an Enter could answer). */
function selectUp(rows: string[]): boolean {
  const dialog = liveDialog(rows).kind
  return (dialog !== 'none' && dialog !== 'login_expired') || detectPrompt(rows) !== null
}

/**
 * A dialog or select drawn in the same frame as the box, above its top rule (`top`): the readers above take a dialog followed by a box as
 * one quoted in the conversation, so this reads the marks a live one has and the reply's text does not: a selector row with an option
 * number (`❯ 1. Yes`), a tool footer (`Esc to cancel`, `Enter to select`), or a solid rule (a second frame). A numbered list in Claude's
 * reply has none of them. BoxFrame.swift's twin, `KeyGuard.dialogAbove`.
 */
const DIALOG_MARKS = [/^\s*❯\s*\d+[.)]\s/, /^\s*(?:Esc to cancel|Enter to (?:select|confirm)|↑\/↓ to navigate)/i]
function dialogAbove(rows: string[], top: number): boolean {
  return rows.slice(0, top).some((r) => isFrameRule(r) || DIALOG_MARKS.some((m) => m.test(r)))
}

/** Claude's input box is what is live, empty or holding exactly Talos's line, with only status rows under it. */
function boxRefusal(escaped: string[], rows: string[], holds: 'empty' | 'ours'): KeyRefusal | null {
  const box = inputBox(rows)
  if (box === null) return { why: 'no_input_box' }
  // drawn from column 0, as Claude Code draws it: a frame a status line prints is indented (Fable R2-4 on the pair)
  if (!boxAtColumn0(rows, box)) return { why: 'box_not_at_column_0' }
  // under the box only Claude Code's own status rows (a rule, a second frame, a menu: none of them is one)
  const shapes = { unknown: [] as string[], refused: [] as string[] }
  const strange = strangeRowUnder(rows, box[1], shapes)
  if (strange !== null) {
    note('status_part_refused', shapes.refused)
    return { why: 'row_under_box', row: auditRow(strange) }
  }
  // a context part, a tip or an update notice in unknown words (#2429) is read only when no dialog or select is drawn above the box (#2105)
  const fresh = freshUnderBox(rows, box[1])
  if (fresh !== null && (selectUp(rows.slice(0, box[1] + 1)) || dialogAbove(rows, box[0] - 1)))
    return { why: 'row_under_box', row: auditRow(fresh) }
  const draft = draftPresent(escaped)
  if (holds === 'empty') return draft === false ? allowed(shapes) : { why: 'box_not_empty' }
  if (draft !== true || exactBoxText(rows, box) !== WORKER_POINTER_TEXT) return { why: 'box_not_our_line' }
  // the Enter (and Backspaces with it): also no select or dialog anywhere on the pane, read in this same capture, nothing awaited
  // between this verdict and the key (tmux-host.ts unlessInMode). A select drawn after this capture is the residual (SECURITY.md);
  // enter-check.ts detects it after the Enter.
  // (`login_expired` is the sign-in hint under a live box, not a select an Enter could answer)
  if (selectUp(rows)) return { why: 'prompt_on_pane' }
  return allowed(shapes)
}

/** How soon after the account question's answer the screen that follows may be answered (issue 1288). */
export const ACCOUNT_CONFIRM_WINDOW_MS = 4000

/** What binds the account-confirm screen to the question before it: that question's accounts and how long ago its row-4 Enter went. */
export type AccountBind = { accounts: AccountPair; ageMs: number }

/**
 * One pane's memory of the account question's row-4 Enter, in this process only: the host of that pane keeps it, so a record never reaches
 * another pane. It is good for ACCOUNT_CONFIRM_WINDOW_MS and for one key (`spend`).
 */
export class AccountSwitchRecord {
  private rec: { at: number; accounts: AccountPair } | null = null
  note(accounts: AccountPair, nowMs: number): void {
    this.rec = { at: nowMs, accounts }
  }
  /** The record, or null when there is none. Not spent. */
  peek(nowMs: number): AccountBind | null {
    return this.rec ? { accounts: this.rec.accounts, ageMs: nowMs - this.rec.at } : null
  }
  spend(): void {
    this.rec = null
  }
}

/** The screen after the account question may be answered only right after that question's answer, and when it speaks of those accounts. */
function confirmBound(rows: string[], bind: AccountBind | null | undefined): boolean {
  if (!bind || !(bind.ageMs >= 0 && bind.ageMs <= ACCOUNT_CONFIRM_WINDOW_MS)) return false
  return confirmNamesAccount(rows, bind.accounts)
}

/** The live region is exactly the screen `kind`, read by that kind's own exact reader. */
function dialogLive(rows: string[], kind: DialogKeyKind): boolean {
  const region = rows.slice(regionStart(rows))
  // the account question reads its own title and rows (no rule is needed above them), and the screen after it its own Select
  if (kind === 'account_switch') return readDialog(rows)?.kind === 'account_switch'
  if (kind === 'account_confirm') return readAccountConfirm(rows) !== null
  // the same exact reader first-start answers by (without the colour check: the two must agree, or a start stalls)
  if (kind === 'trust' || kind === 'mcp_consent' || kind === 'bypass') return readDialog(region)?.kind === kind
  return firstStartScreen(region).kind === kind
}

/** The screen, read whole, is the card's own, and the key is one that card has. */
function paneLive(rows: string[], k: PaneKey): boolean {
  const s = readPaneSelect(rows)
  if (s === null || s.kind !== k.kind || s.bound !== k.bound) return false
  return k.kind === 'usage_limit' || (takesDigits(s) && buttonNumbers(s).includes(k.number))
}

/** Why a key meant as `intent` may not go to a pane showing `escaped` (its coloured rows; null: unread), or null: it may. */
export function keyRefusal(
  escaped: readonly string[] | null,
  intent?: KeyIntent,
  bind?: AccountBind | null,
  key?: string,
): KeyRefusal | null {
  if (escaped === null) return { why: 'unreadable' }
  if (intent === undefined) return { why: 'no_intent' }
  const all = [...escaped]
  while (all.length > 0 && stripEscapes(all[all.length - 1] as string).trim() === '') all.pop()
  const rows = all.map(stripEscapes)
  if (isUsageLimit(rows))
    return intent.type === 'pane' && intent.kind === 'usage_limit' && paneLive(rows, intent)
      ? null
      : { why: 'usage_limit' }
  if (intent.type === 'pane')
    return intent.kind !== 'usage_limit' && paneLive(rows, intent) ? null : { why: `not_${intent.kind}` }
  if (intent.type === 'box') return boxRefusal(all, rows, intent.holds)
  if (!dialogLive(rows, intent.kind)) return { why: `not_${intent.kind}` }
  // the account question takes an Enter only with the cursor on its fourth row ("Continue, and don't ask again"), as this read shows it
  if (intent.kind === 'account_switch' && key === 'Enter') {
    const d = readDialog(rows)
    if (d?.kind !== 'account_switch' || d.cursor !== 3) return { why: 'account_switch_row' }
  }
  // the screen after the account question is answered only right after that question, on the same pane, and when it names those accounts
  if (intent.kind === 'account_confirm' && !confirmBound(rows, bind)) return { why: 'account_confirm_unbound' }
  return null
}

/** Whether a key meant as `intent` may go to a pane showing `escaped`. */
export function keysAllowed(escaped: readonly string[] | null, intent?: KeyIntent, bind?: AccountBind | null): boolean {
  return keyRefusal(escaped, intent, bind) === null
}
