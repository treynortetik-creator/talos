// The live permission card (docs/CLAUDE-CODE.md C3.2, C3.9). Claude Code asked to run a tool; the bridge turned the request into
// this card. One tap (owner, 2026-11-21: "If I click Approve, it's approved"): the card in the thread shows what Claude wants in
// one plain line, with Deny and Allow on its face. "Details" opens a full-screen sheet with the whole call for anyone who wants
// to read it; Allow there is enabled at once. Nothing is gated on scrolling or zoom, and a push or /card/:id only scrolls to the
// card and arms it. Allow exists only when the card is exactly what the bridge composed and nothing cuts or hides a part of the
// call (permissionCardAllowsPrimary, the same function the bridge re-checks). Hidden and direction-changing characters are shown
// as visible markers. Deny is always there. What Claude wants to run is ALWAYS on the card's face (the start of the call and its
// "Ends with:" line when the box does not show all of it), never inside a disclosure: the explanation is an extra sentence, never a stand-in for the call, and Allow
// does not wait for it. Only the whole body is behind Details. A third button, "Allow ... for the rest of this session", shows only on a card the hook raised
// when Claude Code offered a plain rule that has content (`session_allow`, checked again here); it signs the same Allow with `session`.
// A fourth, "Always allow: ...", shows when the bridge also says it can keep those rules (`session_allow.always_scope`, ALWAYS_ALLOW_TOOLS_FEATURE).
// Everything is plain text. There is no Edit and no revise.
import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  AlwaysToolScope,
  alwaysToolButtonWords,
  alwaysToolScopeWords,
  alwaysToolWarning,
  type CardT,
  cardExpiryMs,
  cleanDenyNote,
  cleanSessionRules,
  EXPLAIN_FAILED_TEXT,
  type ExplainShown,
  explainChip,
  explainShown,
  LEGACY_TOO_LONG_BODY,
  PERMISSION_ASKED_WHY_TEXT,
  PERMISSION_DEFAULT_NO_WARNING,
  PERMISSION_DENY_NOTE_MAX,
  PERMISSION_MAYBE_ANSWERED,
  PERMISSION_MAYBE_ANSWERED_MS,
  PERMISSION_TOO_LONG_BODY,
  permissionCallTail,
  permissionCardAllowsPrimary,
  permissionRequestOf,
  type SessionRuleT,
  sessionAllowWords,
} from '@talos-app/protocol'
import { Fragment, type ReactNode, type Ref, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { enterApproval } from '../../lib/approvalOpen.ts'
import { dropTaps } from '../../lib/ghostTap.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { cn } from '../../ui/cn.ts'
import { IconAlert, IconChevron } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { Textarea } from '../../ui/textarea.tsx'
import { useAnswerDraft } from './answerDrafts.ts'
import {
  ButtonRow,
  PHONE_BUTTON,
  PHONE_BUTTON_ALWAYS,
  PHONE_BUTTON_OUTLINE,
  PHONE_CHOICE,
  spokenName,
  usePhoneCard,
} from './phoneCard.tsx'
import {
  cardShownTitle,
  coversParts,
  exactCommand,
  explainedTitle,
  explainMismatch,
  proposedPlan,
  startsWithRm,
} from './phonePermission.ts'
import { talosToolWordsOf } from './talosToolWords.ts'
import type { PermissionReview } from './usePermissionReview.ts'
import { useVisualViewport } from './useVisualViewport.ts'
import { formatExpiry, revealHidden } from './util.ts'

/** How much of the call the compact card in the thread shows; the sheet shows all of it. */
const PREVIEW_CHARS = 160

type Props = {
  card: CardT
  review?: PermissionReview | undefined
  header: ReactNode
  titleId: string
  rootRef: Ref<HTMLElement>
  pulse: boolean
  /** Opened from a push or /card/:id: the card is scrolled to and armed (CardView), the sheet stays shut. */
  highlighted?: boolean | undefined
  hash: string
  now: number
  busy: boolean
  error: string | null
  onAllow: () => void
  /** Allow, and the same kind of call for the rest of this session (signed `session`). Offered only on a card with a clean `session_allow`. */
  onAllowSession?: (() => void) | undefined
  /** Allow, and keep the rules as an Always allow in the scope named (signed `always` + `always_hash`). Offered only with the words below. */
  onAlwaysAllow?: (() => void) | undefined
  /** The Always allow button's words (alwaysToolShown), or undefined: no such button. */
  alwaysWords?: string | undefined
  /** The plain warning on the button when a rule is far broader than it looks (alwaysToolShown), or undefined. */
  alwaysWarning?: string | undefined
  /** The rules and scope behind those words (alwaysToolShown), for the phone's line under the buttons. */
  alwaysShown?: { rules: SessionRuleT[]; scope: string; scopeName: string } | null | undefined
  onDeny: () => void
  /** Deny with the owner's cleaned words (undefined: nothing left to say, a plain Deny). Offered only on a card with `deny_note`. */
  onDenyWithNote?: ((note: string | undefined) => void) | undefined
}

/**
 * Whether a scroll box shows everything in it. Checked after every draw (the card draws each second), and false until it is known,
 * so "Ends with:" goes only when the whole call is on screen.
 */
function useShowsAll<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [all, setAll] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    setAll(el !== null && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight)
  })
  return [ref, all] as const
}

export function PermissionCardLive(props: Props) {
  const { card, header, titleId, rootRef, pulse, hash, now, busy, error, onDeny } = props
  const allowable = permissionCardAllowsPrimary(card)
  const [localOpen, setLocalOpen] = useState(false)
  const open = props.review?.open ?? localOpen
  const showReview = props.review?.show ?? (() => setLocalOpen(true))
  const closeReview = props.review?.close ?? (() => setLocalOpen(false))
  const summary = card.fields.find((f) => f.key === 'summary')
  const maybeAnswered = now - Date.parse(card.created_at) >= PERMISSION_MAYBE_ANSWERED_MS
  const reason = card.warning ?? (allowable ? null : "This card can't approve the call.")
  const body = card.body ?? ''
  // an older bridge's too-long card carries a placeholder sentence, not the call: never shown as if it were the call
  const showable = body !== '' && body !== PERMISSION_TOO_LONG_BODY && body !== LEGACY_TOO_LONG_BODY
  const cut = [...body].length > PREVIEW_CHARS
  const preview = cut ? `${[...body].slice(0, PREVIEW_CHARS).join('')}…` : body
  const shown = explainShown(card.explain, card.created_at, now)
  const mismatch = explainMismatch(card, now)
  const sessionWords = sessionWordsOf(card, allowable, mismatch, props.onAllowSession)
  const plan = allowable ? proposedPlan(card) : undefined
  // Talos's own tools read in plain words on the compact card; the whole call stays behind Details
  const words = allowable && !plan ? talosToolWordsOf(card) : undefined
  const [callBox, callShown] = useShowsAll<HTMLPreElement>()
  // The compact box draws all of an uncut call; Talos's plain words stand in for it, so they keep its real end.
  const whole = allowable ? !cut && !words : callShown
  // the phone's drawing; a plan approval keeps its own
  const phoneWidth = usePhoneCard()
  const phone = phoneWidth && permissionRequestOf(card)?.tool_name !== 'ExitPlanMode'
  // the sentence used as the phone's title is not said a second time under it
  const explained = explainedTitle(card, phoneWidth, now)
  const title = cardShownTitle(card, phoneWidth, now)
  const command = phone && allowable && !words ? exactCommand(card, PREVIEW_CHARS) : null
  const covers =
    sessionWords && props.onAlwaysAllow && props.alwaysWords && props.alwaysShown
      ? coversParts(props.alwaysShown.rules)
      : null
  const coversId = useId()
  const [{ open: noteOpen }, onNoteDraft] = useAnswerDraft(card.id, hash)
  const [moreOpen, setMoreOpen] = useState(false)
  // a note being written keeps its place open, also after the card was away
  const choicesOpen = moreOpen || noteOpen
  const hasChoices = allowable || Boolean(card.deny_note && props.onDenyWithNote)
  const primaryWords = mismatch ? 'Allow anyway' : card.primary_label
  const call = (
    <>
      <p className="mt-2 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
        {words ? 'What it will do' : command !== null ? 'Command' : 'The call'}
      </p>
      {allowable ? (
        // the compact card: the start of the call; the whole of it is behind Details
        <div className="mt-1 rounded-button bg-surface-2 p-2 font-mono text-sm text-text">
          <span
            data-testid="permission-preview"
            className="block whitespace-pre-wrap [overflow-wrap:anywhere] break-all"
          >
            {command ? command.text : revealHidden(words ? words.lines.join('\n') : preview)}
          </span>
        </div>
      ) : (
        <pre
          ref={callBox}
          data-testid="permission-call"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box must be reachable by keyboard
          tabIndex={0}
          className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] break-all rounded-button bg-surface-2 p-2 font-mono text-sm text-text"
        >
          {revealHidden(body)}
        </pre>
      )}
      {showable && !whole && command === null ? <TailLine body={body} /> : null}
      {command?.cut ? <TailLine body={command.cut} /> : null}
      {command?.notes.map((note) => (
        <p
          key={note}
          data-testid="permission-command-note"
          className="mt-1 text-sm text-text-2 [overflow-wrap:anywhere]"
        >
          {note}
        </p>
      ))}
    </>
  )
  return (
    <article
      ref={rootRef}
      aria-labelledby={titleId}
      data-card-id={card.id}
      data-card-state="pending"
      data-card-kind="permission"
      data-talos-protected=""
      data-payload-hash={hash}
      className={cn(
        'incised rounded-card border border-warn bg-surface p-4 transition-shadow duration-[var(--dur-2)] ease-talos',
        pulse && 'ring-2 ring-accent',
      )}
    >
      {header}
      <h3 id={titleId} className="mt-1 text-lg font-medium text-text">
        {revealHidden(title)}
      </h3>
      <ExplainBlock
        quietReads={phone && !mismatch}
        shown={
          explained && shown.kind === 'ready'
            ? { ...shown, explain: { ...shown.explain, sentence: explained.rest } }
            : shown
        }
      />
      {plan ? (
        <div className="my-3 max-h-80 overflow-auto whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {revealHidden(plan.text)}
        </div>
      ) : null}
      {(!plan || plan.hasOtherInputs) && call}
      {summary && !allowable ? <SummaryBlock label={summary.label} value={summary.value} /> : null}
      {reason ? (
        <p role="status" className="mt-3 flex items-start gap-1.5 text-sm text-warn">
          <IconAlert width={16} height={16} className="mt-0.5 shrink-0" />
          {revealHidden(reason)}
        </p>
      ) : null}
      {phone && startsWithRm(card) ? <DeletesLine /> : null}
      {card.default_no && card.warning !== PERMISSION_DEFAULT_NO_WARNING ? (
        <p role="status" data-testid="permission-default-no" className="mt-2 text-sm text-warn">
          {PERMISSION_DEFAULT_NO_WARNING}
        </p>
      ) : null}
      <AskedWhy card={card} />
      {allowable && permissionRequestOf(card)?.tool_name === 'ExitPlanMode' ? (
        <p className="mt-2 text-sm text-text-2">
          Starting this plan gives Claude the same access it had before planning. That may include full access.
        </p>
      ) : null}
      {maybeAnswered ? <p className="mt-2 text-sm text-text-2">{PERMISSION_MAYBE_ANSWERED}</p> : null}
      {error && !open ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {phone ? (
        <div className="mt-3 space-y-2">
          <ButtonRow>
            <AnswerButton
              variant={mismatch ? 'primary' : 'danger'}
              className={mismatch ? PHONE_BUTTON : PHONE_BUTTON_OUTLINE}
              aria-label={spokenName('Deny', revealHidden(card.kill_label))}
              disabled={busy}
              onClick={onDeny}
            >
              Deny
            </AnswerButton>
            {hasChoices ? (
              <Button
                variant="outline"
                className={PHONE_BUTTON}
                aria-expanded={choicesOpen}
                onClick={() => {
                  setMoreOpen(!choicesOpen)
                  if (noteOpen) onNoteDraft(() => ({ open: false }))
                }}
              >
                More choices
                <IconChevron
                  width={16}
                  height={16}
                  aria-hidden="true"
                  className={cn('ml-1 shrink-0 transition-transform', choicesOpen ? '-rotate-90' : 'rotate-90')}
                />
              </Button>
            ) : null}
          </ButtonRow>
          {hasChoices && choicesOpen ? (
            <div data-testid="permission-choices">
              {sessionWords && props.onAllowSession ? (
                <SessionButton words={sessionWords} busy={busy} onClick={props.onAllowSession} row={PHONE_CHOICE} />
              ) : null}
              {allowable ? (
                <Button
                  variant="ghost"
                  className={cn('mt-2', PHONE_CHOICE)}
                  disabled={busy}
                  onClick={showReview}
                  data-testid="permission-open"
                >
                  Details
                </Button>
              ) : null}
              {card.deny_note && props.onDenyWithNote ? (
                <DenyNote cardId={card.id} hash={hash} busy={busy} onSend={props.onDenyWithNote} row={PHONE_CHOICE} />
              ) : null}
            </div>
          ) : null}
          {allowable ? (
            <ButtonRow>
              {covers !== null ? (
                <AnswerButton
                  className={cn(PHONE_BUTTON_ALWAYS, props.alwaysWarning && 'border-2 border-warn')}
                  aria-describedby={coversId}
                  disabled={busy}
                  onClick={props.onAlwaysAllow}
                  data-card-always=""
                  data-card-always-broad={props.alwaysWarning ? '' : undefined}
                >
                  Always Allow
                </AnswerButton>
              ) : null}
              <AnswerButton
                means={String(mismatch)}
                variant={mismatch ? 'outline' : 'primary'}
                className={PHONE_BUTTON}
                aria-label={spokenName(primaryWords, revealHidden(title))}
                disabled={busy}
                onClick={props.onAllow}
                data-card-primary=""
              >
                {primaryWords}
              </AnswerButton>
            </ButtonRow>
          ) : null}
          {allowable && covers !== null ? (
            <p id={coversId} data-testid="card-always-covers" className="text-sm text-text-2 [overflow-wrap:anywhere]">
              Always Allow covers{' '}
              {covers.map((part, i) => (
                <Fragment key={part.code}>
                  {i === 0 ? '' : i === covers.length - 1 ? ' and ' : ', '}
                  {part.lead}
                  <code className="font-mono">{revealHidden(part.code)}</code>
                </Fragment>
              ))}
              {props.alwaysShown && props.alwaysShown.scope !== 'main'
                ? ` in ${revealHidden(props.alwaysShown.scopeName)}`
                : ''}
              .
              {props.alwaysWarning ? (
                <span className="block font-semibold text-warn" data-testid="always-warning">
                  {revealHidden(props.alwaysWarning)}
                </span>
              ) : null}
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <AnswerButton variant={mismatch ? 'primary' : 'danger'} disabled={busy} onClick={onDeny}>
              {card.kill_label}
            </AnswerButton>
            {allowable ? (
              <>
                <Button variant="ghost" disabled={busy} onClick={showReview} data-testid="permission-open">
                  Details
                </Button>
                <AnswerButton
                  means={String(mismatch)}
                  variant={mismatch ? 'outline' : 'primary'}
                  className="ml-auto"
                  disabled={busy}
                  onClick={props.onAllow}
                  data-card-primary=""
                >
                  {mismatch ? 'Allow anyway' : plan ? 'Start this plan' : card.primary_label}
                </AnswerButton>
              </>
            ) : null}
          </div>
          {sessionWords && props.onAllowSession ? (
            <SessionButton words={sessionWords} busy={busy} onClick={props.onAllowSession} />
          ) : null}
          {sessionWords && props.alwaysWords && props.onAlwaysAllow ? (
            <SessionButton
              words={props.alwaysWords}
              busy={busy}
              onClick={props.onAlwaysAllow}
              always
              warning={props.alwaysWarning}
            />
          ) : null}
          {card.deny_note && props.onDenyWithNote ? (
            <DenyNote cardId={card.id} hash={hash} busy={busy} onSend={props.onDenyWithNote} />
          ) : null}
        </>
      )}
      <p className="mt-2 font-mono text-xs text-text-2" data-testid="card-expiry">
        Expires {formatExpiry(new Date(cardExpiryMs(card)).toISOString(), now)} if untouched
      </p>
      {open && allowable ? <ApprovalSheet {...props} summaryValue={summary?.value} onClose={closeReview} /> : null}
    </article>
  )
}

/** Said on a phone when the call itself is a command that starts with `rm`. */
function DeletesLine() {
  return (
    <p role="status" data-testid="permission-deletes" className="mt-2 flex items-start gap-1.5 text-sm text-warn">
      <IconAlert width={16} height={16} className="mt-0.5 shrink-0" />
      Deletes files. Can't be undone.
    </p>
  )
}

/** One muted line on why Claude Code asked, only when the bridge proved the reason (`asked_why`); nothing when it is not known. */
function AskedWhy({ card }: { card: CardT }) {
  const text = card.asked_why ? PERMISSION_ASKED_WHY_TEXT[card.asked_why] : undefined
  if (!text) return null
  return (
    <p data-testid="permission-asked-why" className="mt-2 text-sm text-text-2">
      {text}
    </p>
  )
}

/**
 * "Deny with a note": a small link under the buttons (plain Deny stays one tap). It opens a box for a few words, which go to the agent
 * in the hook's deny answer so it learns what to do instead. Only on a card the hook raised (`deny_note`): a channel-relay verdict has
 * no room for words. The box holds at most PERMISSION_DENY_NOTE_MAX characters; what is sent is the cleaned text, or a plain Deny
 * when nothing is left. The words are kept for this card and this call only (answerDrafts.ts), and the card and its sheet share them.
 */
function DenyNote({
  cardId,
  hash,
  busy,
  onSend,
  row,
}: {
  /** The phone's row look for the closed link. */
  row?: string
  cardId: string
  hash: string
  busy: boolean
  onSend: (note: string | undefined) => void
}) {
  const [{ open, text }, onDraft] = useAnswerDraft(cardId, hash)
  const setOpen = (v: boolean) => onDraft(() => ({ open: v }))
  if (!open)
    return (
      <div className="mt-2">
        <Button variant="ghost" className={row} disabled={busy} onClick={() => setOpen(true)}>
          Deny with a note
        </Button>
      </div>
    )
  return (
    <div className="mt-2" data-testid="deny-note">
      <Textarea
        aria-label="Note for Claude"
        placeholder="Tell Claude what to do instead (optional)"
        className="min-h-16 text-sm"
        value={text}
        disabled={busy}
        onChange={(e) => {
          // by code points: maxLength counts UTF-16 units and would stop 300 emoji at 150
          const words = [...e.target.value].slice(0, PERMISSION_DENY_NOTE_MAX).join('')
          onDraft(() => ({ text: words }))
        }}
      />
      <p data-testid="deny-note-count" className="mt-1 text-right font-mono text-xs text-text-2">
        {[...text].length}/{PERMISSION_DENY_NOTE_MAX}
      </p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <AnswerButton variant="danger" disabled={busy} onClick={() => onSend(cleanDenyNote(text))}>
          Send deny
        </AnswerButton>
        <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

/** The plain explanation: a line while it is coming, the failed text, or the chip and the sentence. Plain text only. */
function ExplainBlock({ shown, quietReads = false }: { shown: ExplainShown; quietReads?: boolean }) {
  // on a phone "Reads files" may go when nothing is wrong; every other chip stays
  if (shown.kind === 'none') return null
  return (
    <div aria-live="polite" className="mt-2">
      {shown.kind === 'waiting' ? (
        <p data-testid="permission-explain-waiting" className="text-sm text-text-2">
          Reading the command…
        </p>
      ) : shown.kind === 'failed' ? (
        <p data-testid="permission-explain-failed" className="text-sm text-text-2">
          {EXPLAIN_FAILED_TEXT}
        </p>
      ) : (
        <div data-testid="permission-explain">
          {quietReads && explainChip(shown.explain) === 'Reads files' ? null : (
            <span
              data-testid="permission-explain-chip"
              className={cn(
                'inline-block rounded-full border px-2 py-0.5 text-xs font-semibold',
                shown.explain.mismatch ? 'border-warn text-warn' : 'border-line text-text-2',
              )}
            >
              {explainChip(shown.explain)}
            </span>
          )}
          {shown.explain.sentence ? (
            <p
              data-testid="permission-explain-sentence"
              className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-text"
            >
              {revealHidden(shown.explain.sentence)}
            </p>
          ) : null}
        </div>
      )}
    </div>
  )
}

// A call Claude gave no description for (empty, or only spaces) says so, never a bare heading. The protocol already shows a
// line break or tab as a mark (⏎ ⇥) and an invisible character as [U+XXXX], so any other value has something to show.
const NO_DESCRIPTION_TEXT = 'No description given'
/**
 * The words of the third button, or null when there is none. The rules are Claude Code's own text, so they are checked again here
 * (the same checks as the hook and the bridge), and each must be for the tool this card is about: a rule that is not exactly what
 * the card is for, or has any hidden character, shows no button.
 */
function sessionWordsOf(card: CardT, canAllow: boolean, mismatch: boolean, onAllowSession: unknown): string | null {
  if (!onAllowSession || !canAllow || mismatch) return null
  const rules = sessionRulesShown(card)
  return rules ? sessionAllowWords(rules) : null
}

/** The rules the third button shows, checked again here and each for this card's own tool; null when there is none to show. The owner signs the hash of exactly these. */
export function sessionRulesShown(card: CardT): SessionRuleT[] | null {
  const rules = cleanSessionRules(card.session_allow?.rules)
  const tool = (card.payload as { tool_name?: unknown } | null | undefined)?.tool_name
  return rules && typeof tool === 'string' && rules.every((r) => r.tool === tool) ? rules : null
}

/**
 * What the Always allow button shows and signs, or null when there is none: the rules the third button shows (checked again here), the
 * scope the bridge named (`main` or a thread id, checked again), and the words with the scope by its name. The owner signs the hash of
 * exactly these rules and this scope (`alwaysToolHash`), so a relay that rewrites either gets a plain allow and nothing is kept.
 */
export function alwaysToolShown(
  card: CardT,
  threadName: string,
): { rules: SessionRuleT[]; scope: string; scopeName: string; words: string; warning: string | undefined } | null {
  const rules = sessionRulesShown(card)
  const scope = AlwaysToolScope.safeParse(card.session_allow?.always_scope)
  if (!rules || !scope.success) return null
  const name = alwaysToolScopeWords(scope.data, scope.data === card.thread_id ? threadName : undefined)
  // computed here from the rules the owner signs (never carried on the card): a relay cannot take a warning away
  return {
    rules,
    scope: scope.data,
    scopeName: name,
    words: alwaysToolButtonWords(rules, name),
    warning: alwaysToolWarning(rules),
  }
}

function SessionButton({
  words,
  busy,
  onClick,
  always,
  warning,
  row,
}: {
  /** The phone's row look, in place of the computer's. */
  row?: string
  words: string
  busy: boolean
  onClick: () => void
  always?: boolean
  warning?: string | undefined
}) {
  // "Always allow" is a lasting grant, so it never looks like the session button: a heavier accent border and a tint, and the warning colour
  // with the plain warning inside the button when a rule is far broader than it looks
  const look = !always ? '' : warning ? ' border-2 border-warn bg-surface-2' : ' border-2 border-accent bg-tint'
  return (
    <AnswerButton
      variant="outline"
      className={`mt-2 h-auto w-full whitespace-normal py-2 text-left [overflow-wrap:anywhere]${look}${row ? ` ${row}` : ''}`}
      disabled={busy}
      onClick={onClick}
      data-card-session={always ? undefined : ''}
      data-card-always={always ? '' : undefined}
      data-card-always-broad={always && warning ? '' : undefined}
    >
      <span className="flex flex-col gap-1">
        <span>{revealHidden(words)}</span>
        {always && warning ? (
          <span className="font-semibold text-warn" data-testid="always-warning">
            {revealHidden(warning)}
          </span>
        ) : null}
      </span>
    </AnswerButton>
  )
}

function SummaryBlock({ label, value }: { label: string; value: string }) {
  const blank = /^ *$/.test(value)
  return (
    <div data-testid="permission-summary" className="mt-3 text-sm">
      <p className="text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">{label}</p>
      {blank ? (
        <p className="mt-1 italic text-text-2">{NO_DESCRIPTION_TEXT}</p>
      ) : (
        <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] break-all text-text">{revealHidden(value)}</p>
      )}
    </div>
  )
}

function TailLine({ body }: { body: string }) {
  return (
    <p data-testid="permission-tail" className="mt-1 [overflow-wrap:anywhere] break-all font-mono text-xs text-text-2">
      <span className="font-sans font-semibold uppercase tracking-[var(--tracking-caps)]">Ends with:</span>{' '}
      {revealHidden(permissionCallTail(body))}
    </p>
  )
}

/**
 * The full-screen approval sheet, the optional "Details" view. position: fixed, sized from the visual viewport (a keyboard or a pan
 * cannot move it off the screen), above everything, with every other floating thing suppressed while it is open
 * (lib/approvalOpen.ts). The whole call is in its own scroll area with the tail pinned under it when it scrolls. Allow is enabled at once.
 */
function ApprovalSheet({
  card,
  titleId,
  hash,
  busy,
  error,
  onAllow,
  onAllowSession,
  onAlwaysAllow,
  alwaysWords,
  alwaysWarning,
  onDeny,
  onDenyWithNote,
  onClose,
  summaryValue,
  now,
}: Props & { summaryValue: string | undefined; onClose: () => void }) {
  const shown = explainShown(card.explain, card.created_at, now)
  const mismatch = explainMismatch(card, now)
  const sessionWords = sessionWordsOf(card, true, mismatch, onAllowSession)
  const vv = useVisualViewport()
  const [scrollBox, callShown] = useShowsAll<HTMLElement>()
  const phone = usePhoneCard()
  const body = card.body ?? ''
  useEffect(() => enterApproval(), [])
  useLayoutEffect(() => () => dropTaps(), []) // the second tap of a double tap here must not reach Stop, which lies under Allow
  return (
    <DialogPrimitive.Root open onOpenChange={(o) => !o && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          data-testid="approval-sheet"
          data-talos-protected=""
          aria-describedby={undefined}
          aria-labelledby={`${titleId}-sheet`}
          // fixed to the visual viewport, above every other layer
          style={{
            position: 'fixed',
            top: vv.top,
            left: vv.left,
            width: vv.width,
            height: vv.height,
            zIndex: 2147483000,
          }}
          className="flex flex-col bg-bg text-text focus-visible:outline-none"
        >
          <div className="flex items-start gap-2 border-b border-line py-3 pt-[max(0.75rem,env(safe-area-inset-top))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]">
            <DialogPrimitive.Title
              id={`${titleId}-sheet`}
              className="min-w-0 flex-1 [overflow-wrap:anywhere] break-all font-display text-lg font-semibold"
            >
              {revealHidden(card.title)}
            </DialogPrimitive.Title>
            <Button variant="ghost" onClick={onClose} data-testid="approval-close">
              Close
            </Button>
          </div>
          <section
            ref={scrollBox}
            data-testid="approval-scroll"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll area must be reachable by keyboard
            tabIndex={0}
            aria-label="The whole call"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]"
          >
            {card.warning ? (
              // what is not shown (or an older Claude Code), where Allow is tapped: a note, never a refusal
              <p data-testid="approval-note" role="status" className="mb-2 flex items-start gap-1.5 text-sm text-warn">
                <IconAlert width={16} height={16} className="mt-0.5 shrink-0" />
                {revealHidden(card.warning)}
              </p>
            ) : null}
            {phone && startsWithRm(card) ? <DeletesLine /> : null}
            {card.default_no && card.warning !== PERMISSION_DEFAULT_NO_WARNING ? (
              <p data-testid="approval-default-no" role="status" className="mb-2 text-sm text-warn">
                {PERMISSION_DEFAULT_NO_WARNING}
              </p>
            ) : null}
            <AskedWhy card={card} />
            <ExplainBlock shown={shown} />
            <p className="mt-2 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">The call</p>
            <pre
              data-testid="permission-call"
              className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] break-all rounded-button bg-surface-2 p-2 font-mono text-sm text-text"
            >
              {revealHidden(body)}
            </pre>
            {summaryValue !== undefined ? <SummaryBlock label="Claude's summary" value={summaryValue} /> : null}
          </section>
          <div className="border-t border-line pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]">
            {callShown ? null : <TailLine body={body} />}
            {error ? (
              <p role="alert" className="mt-2 text-sm text-danger">
                {error}
              </p>
            ) : null}
            {card.deny_note && onDenyWithNote ? (
              <DenyNote cardId={card.id} hash={hash} busy={busy} onSend={onDenyWithNote} />
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <AnswerButton variant={mismatch ? 'primary' : 'danger'} disabled={busy} onClick={onDeny}>
                {card.kill_label}
              </AnswerButton>
              <AnswerButton
                means={String(mismatch)}
                variant={mismatch ? 'outline' : 'primary'}
                className="ml-auto"
                disabled={busy}
                onClick={onAllow}
              >
                {mismatch ? 'Allow anyway' : card.primary_label}
              </AnswerButton>
            </div>
            {sessionWords && onAllowSession ? (
              <SessionButton words={sessionWords} busy={busy} onClick={onAllowSession} />
            ) : null}
            {sessionWords && alwaysWords && onAlwaysAllow ? (
              <SessionButton words={alwaysWords} busy={busy} onClick={onAlwaysAllow} always warning={alwaysWarning} />
            ) : null}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
