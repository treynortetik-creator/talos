// The live permission card (docs/CLAUDE-CODE.md C3.2, C3.9). Claude Code asked to run a tool; the bridge turned the request into
// this card. The same card on a computer and a phone: a plain title and one sentence made from the real call (plain-call.ts), else
// Talos's explanation, else a line that says Talos can't check it, with the agent's own words under it. Every warning stands on the face. The exact call and the agent's own
// words, always in quotes, are behind Details, which opens in place. One tap answers (owner, 2026-11-21: "If I click Approve, it's
// approved"); nothing has to be opened first, and what is signed is the card as the bridge composed it, whatever words are drawn.
// Allow exists only when the card is exactly what the bridge composed (permissionCardAllowsPrimary, the same function the bridge
// re-checks). Hidden and direction-changing characters are shown as visible markers. Deny is always there. "Allow this until your agent
// restarts" (in Details) and "Always Allow" show only when Claude Code offered a plain rule that has content (`session_allow`,
// checked again here). Everything is plain text. There is no Edit and no revise.
import {
  AlwaysToolScope,
  alwaysToolScopeWords,
  alwaysToolWarning,
  BLIND_FIND,
  type CardT,
  cardExpiryMs,
  cleanDenyNote,
  cleanSessionRules,
  commandOf,
  EXPLAIN_FAILED_TEXT,
  explainShown,
  isConnector,
  LEGACY_TOO_LONG_BODY,
  PERMISSION_ASKED_WHY_TEXT,
  PERMISSION_DEFAULT_NO_WARNING,
  PERMISSION_DENY_NOTE_MAX,
  PERMISSION_HIDDEN_PREFIX,
  PERMISSION_OLD_CLIENT_WARNING,
  PERMISSION_REPEAT_WARNING,
  PERMISSION_TOO_LONG_BODY,
  permissionCallTail,
  permissionCardAllowsPrimary,
  permissionOpensOf,
  permissionVisibleText,
  type SessionRuleT,
  toolOf,
} from '@talos-app/protocol'
import {
  agentSays,
  authorWords,
  connectorFields,
  explainedMore,
  type Knows,
  knows,
  mailMessage,
  PLAN_ACCESS_TEXT,
  plainAction,
  plainSentence,
  plainWarnings,
  saysAlso,
  withoutPaths,
} from '@talos-app/protocol/plain-call'
import { faceWords, saysItself, talosToolWordsOf } from '@talos-app/protocol/talos-tool-words'
import { Fragment, type ReactNode, type Ref, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { dropTaps } from '../../lib/ghostTap.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { cn } from '../../ui/cn.ts'
import { IconAlert, IconChevron } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { Textarea } from '../../ui/textarea.tsx'
import { useThreadAgent } from '../thread-sessions/threadAgent.ts'
import { useAnswerDraft } from './answerDrafts.ts'
import { FileChangeBox } from './FileChangeBox.tsx'
import { fileChange } from './fileChange.ts'
import {
  ButtonRow,
  PHONE_BUTTON,
  PHONE_BUTTON_ALWAYS,
  PHONE_BUTTON_OUTLINE,
  PHONE_CHOICE,
  spokenName,
} from './phoneCard.tsx'
import {
  agentQuote,
  cardShownTitle,
  coversParts,
  coversWords,
  exactCommand,
  explainMismatch,
  explanationShown,
  proposedPlan,
  type ShownCommand,
  shownCode,
  unexplained,
  unsigned,
} from './phonePermission.ts'
import { formatExpiry, revealHidden } from './util.ts'

type Props = {
  card: CardT
  header: ReactNode
  titleId: string
  rootRef: Ref<HTMLElement>
  pulse: boolean
  /** Opened from a push or /card/:id: the card is scrolled to and armed (CardView), Details stay shut. */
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
  /** What Always Allow would keep (alwaysToolShown), or null: no such button. */
  alwaysShown?: ReturnType<typeof alwaysToolShown> | undefined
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
  const { card, header, titleId, rootRef, pulse, hash, now, busy, error, onDeny, alwaysShown } = props
  const allowable = permissionCardAllowsPrimary(card)
  const other = useThreadAgent(card.thread_id)?.name
  const mismatch = explainMismatch(saysItself(card) ? { ...card, explain: undefined } : card, now)
  const plan = allowable ? proposedPlan(card) : undefined
  // Talos's own tools read in plain words on the face; the whole call stays behind Details
  const raw = allowable && !plan ? talosToolWordsOf(card) : undefined
  const threads = useTalos((s) => s.threads)
  const words = raw && faceWords(raw, (id) => threads.find((t) => t.id === id)?.name)
  const title = cardShownTitle(card)
  const shown = explainShown(saysItself(card) ? undefined : card.explain, card.created_at, now)
  // Talos couldn't read all of the call, or the explanation and Talos (or the agent's own words) contradict each other
  const contradicted = shown.kind === 'ready' && shown.explain.mismatch
  // the plan or the values say it all, unless the explanation does not match or something of the call is not among them
  const told = Boolean((plan && !plan.hasOtherInputs) || (words && !words.unsure)) && !contradicted
  const own = plan || words ? null : plainSentence(card)
  const sure: Knows = told ? 'said' : plan || words ? 'nothing' : knows(card, own)
  const more = own !== null ? explainedMore(card, shown) : null
  const waiting = sure === 'explained' && shown.kind === 'waiting'
  // words can't stand for the call: the card says so, and Deny is the main button
  const doubt =
    contradicted ||
    sure === 'nothing' ||
    more?.worse === true ||
    (sure === 'explained' && (shown.kind !== 'ready' || unexplained(shown.explain.sentence)))
  // until the explanation is there neither button is the main one, unless it can't change that: the main button never moves to the other
  const settling = shown.kind === 'waiting' && !mismatch && sure !== 'nothing'
  const [wasCareful, setWasCareful] = useState(false)
  const careful = mismatch || doubt || wasCareful
  if (careful && !settling && !wasCareful) setWasCareful(true) // an explanation that comes after the give-up time is too late for that
  const face: Face = told
    ? { kind: 'none' }
    : own !== null && sure === 'said'
      ? { kind: 'fixed', text: own }
      : waiting
        ? { kind: 'waiting' }
        : !doubt && shown.kind === 'ready'
          ? { kind: 'explained', text: withoutPaths(explanationShown(shown.explain.sentence)) }
          : { kind: 'unknown' }
  // the look-closely note has a line of its own in the warnings
  const note = card.warning === PERMISSION_DEFAULT_NO_WARNING ? undefined : card.warning
  const reason =
    (note === undefined ? undefined : noteInWords(note, allowable)) ??
    (allowable ? null : "This card can't say yes to this.")
  const warnings = plainWarnings(card, shown, doubt || sure === 'explained')
  // the line that Talos can't tell says this already
  const lines = face.kind === 'unknown' ? warnings.filter((w) => w.text !== BLIND_FIND) : warnings
  // what a yes opens beyond the call comes first, always, in Talos's own words
  const opens = permissionOpensOf(card)
  if (opens) lines.unshift({ id: 'opens', text: opens.say })
  if (plan?.hasOtherInputs)
    lines.push({ id: 'plan-more', text: 'There is more in this than the plan you see here. It is in Details.' })
  // a card that asks for care always says why; every other cause has its own line by now
  if (careful && !settling && !reason && lines.length === 0 && face.kind !== 'unknown')
    lines.push({
      id: 'careful',
      text: contradicted
        ? 'An AI that read this has a doubt about it.'
        : more?.worse
          ? 'An AI that read this sees more in it than Talos does.'
          : "Talos couldn't check this one in time.",
    })
  // the model's words, whatever they say; never among the warnings, which are Talos's
  const unchecked =
    more !== null
      ? more.text
      : doubt && shown.kind === 'ready' && !unexplained(shown.explain.sentence)
        ? shown.explain.sentence
        : null
  // not where the agent's words and the call contradict each other
  const says = face.kind === 'unknown' && !contradicted ? agentSays(card, other) : null
  // the agent and the AI's reading say the same: once, in the words that say more
  const agent = says !== null && unchecked !== null && saysAlso(unchecked, card.seen?.says ?? '') ? null : says
  const reading = agent !== null && unchecked !== null && saysAlso(card.seen?.says ?? '', unchecked) ? null : unchecked
  const change = own !== null && sure === 'said' ? fileChange(card) : null
  const action = isConnector(toolOf(card) ?? '') && own === null && !words ? plainAction(card) : null
  const { fields, left } = connectorFields(card)
  const byField = own === null && !words && !plan
  const message = mailMessage(card, own ?? '')
  const sessionRules = allowable && !mismatch ? sessionRulesShown(card) : null
  const kept = sessionRules && alwaysShown && props.onAlwaysAllow && !plan ? coversParts(alwaysShown.rules) : null
  const coversId = useId()
  const detailsId = useId()
  const [{ open: noteOpen }, onNoteDraft] = useAnswerDraft(card.id, hash)
  const [opened, setOpened] = useState(false)
  // a note being written keeps its place open, also after the card was away
  const open = opened || noteOpen
  // for a call Talos can't tell, Always Allow comes with Details, where the call stands
  const covers = careful && !open ? null : kept
  const primaryWords = careful ? 'Allow anyway' : plan ? 'Start this plan' : card.primary_label
  const warned =
    reason || lines.length > 0 ? (
      <div role="status">
        {reason ? <WarningLine text={revealHidden(reason)} /> : null}
        {lines.map((w) => (
          <WarningLine key={w.id} testId={`permission-${w.id}`} text={w.text} />
        ))}
      </div>
    ) : null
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
      <h3 id={titleId} className="mt-1 text-lg font-medium text-text [overflow-wrap:anywhere]">
        {revealHidden(title)}
      </h3>
      {doubt ? warned : null}
      <FaceLine face={face} agent={agent} />
      {reading === null ? null : (
        <p data-testid="permission-unchecked" className="mt-2 text-sm text-text [overflow-wrap:anywhere]">
          An AI's reading, not confirmed by Talos: {revealHidden(withoutPaths(unsigned(reading)))}
        </p>
      )}
      {action ? (
        <p data-testid="permission-action" className="mt-1 text-sm text-text-2 [overflow-wrap:anywhere]">
          The connector calls this {`\u201c${action}\u201d`}.
        </p>
      ) : null}
      {message ? <PersonText label="Message" text={message} /> : null}
      {(byField ? fields : []).map((f) => (
        <PersonText key={`${f.label} ${f.text}`} label={f.label} text={f.text} />
      ))}
      {byField && left ? <p className="mt-1 text-sm text-text-2">There is more to this in Details.</p> : null}
      {change && !open ? <FileChangeBox change={change} onOpen={() => setOpened(true)} /> : null}
      {plan ? (
        <div className="my-3 max-h-80 overflow-auto whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {revealHidden(plan.text.replace(/\n{4,}/g, (s) => `\n\u27e8${s.length} lines\u27e9\n`))}
        </div>
      ) : null}
      {words?.lines.map((line) => (
        <p key={line} data-testid="permission-preview" className="mt-1 text-sm text-text [overflow-wrap:anywhere]">
          {revealHidden(line)}
        </p>
      ))}
      {doubt ? null : warned}
      {card.seen?.author ? (
        <p data-testid="permission-author" className="mt-2 text-sm text-text [overflow-wrap:anywhere]">
          {revealHidden(authorWords(card.seen.author))}
        </p>
      ) : null}
      {allowable && toolOf(card) === 'ExitPlanMode' ? (
        <p className="mt-2 text-sm text-text-2">{PLAN_ACCESS_TEXT}</p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div className="mt-3 space-y-2">
        <ButtonRow>
          <AnswerButton
            variant={careful && !settling ? 'primary' : 'danger'}
            className={careful && !settling ? PHONE_BUTTON : PHONE_BUTTON_OUTLINE}
            aria-label={spokenName('Deny', revealHidden(card.kill_label))}
            disabled={busy}
            onClick={onDeny}
          >
            Deny
          </AnswerButton>
          <Button
            variant="outline"
            className={PHONE_BUTTON}
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            data-testid="permission-open"
            onClick={() => {
              setOpened(!open)
              if (noteOpen) onNoteDraft(() => ({ open: false }))
            }}
          >
            Details
            <IconChevron
              width={16}
              height={16}
              aria-hidden="true"
              className={cn('ml-1 shrink-0 transition-transform', open ? '-rotate-90' : 'rotate-90')}
            />
          </Button>
        </ButtonRow>
        {open ? (
          <Details
            {...props}
            id={detailsId}
            other={other}
            said={face.kind === 'explained'}
            sessionRules={sessionRules}
            covers={covers}
          />
        ) : null}
        {allowable ? (
          <ButtonRow>
            {covers !== null ? (
              <AnswerButton
                className={cn(PHONE_BUTTON_ALWAYS, alwaysShown?.warning && 'border-2 border-warn')}
                aria-describedby={coversId}
                disabled={busy}
                onClick={props.onAlwaysAllow}
                data-card-always=""
                data-card-always-broad={alwaysShown?.warning ? '' : undefined}
              >
                Always Allow
              </AnswerButton>
            ) : null}
            <AnswerButton
              means={String(careful)}
              variant={careful || settling ? 'outline' : 'primary'}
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
        {covers !== null && alwaysShown ? (
          <p id={coversId} data-testid="card-always-covers" className="text-sm text-text-2 [overflow-wrap:anywhere]">
            Always Allow says yes to {coversWords(alwaysShown.rules, commandOf(card))}
            {/* narrower than everywhere: said by the thread's name; Details name the main agent */}
            {alwaysShown.scope === 'main' ? '' : `, in ${revealHidden(alwaysShown.scopeName)}`}.
            {alwaysShown.warning ? (
              <span className="block font-semibold text-warn" data-testid="always-warning">
                That covers far more than this one request, and your agent won't ask again.
              </span>
            ) : null}
          </p>
        ) : null}
      </div>
    </article>
  )
}

type Face =
  | { kind: 'none' }
  | { kind: 'fixed'; text: string }
  | { kind: 'explained'; text: string }
  | { kind: 'waiting' }
  | { kind: 'unknown' }

/** Two lines are kept free for a sentence that may still come, so the buttons stay where they are. */
function FaceLine({ face, agent }: { face: Face; agent: string | null }) {
  if (face.kind === 'none') return null
  return (
    <div aria-live="polite" className={cn('mt-1 text-sm', face.kind !== 'fixed' && 'min-h-10')}>
      {face.kind === 'waiting' ? (
        <p data-testid="permission-explain-waiting" className="text-text-2">
          Working out what this does…
        </p>
      ) : face.kind === 'unknown' ? (
        <>
          <WarningLine testId="permission-explain-failed" text={EXPLAIN_FAILED_TEXT} />
          {agent === null ? null : (
            <p data-testid="permission-agent-says" className="mt-1 text-text [overflow-wrap:anywhere]">
              {revealHidden(agent)}
            </p>
          )}
        </>
      ) : (
        <p
          data-testid={face.kind === 'fixed' ? 'permission-plain-sentence' : 'permission-explain-sentence'}
          className="whitespace-pre-wrap text-text [overflow-wrap:anywhere]"
        >
          {revealHidden(face.text)}
        </p>
      )}
    </div>
  )
}

function WarningLine({ text, testId }: { text: string; testId?: string }) {
  return (
    <p data-testid={testId} className="mt-2 flex items-start gap-1.5 text-sm text-warn">
      <IconAlert width={16} height={16} className="mt-0.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </p>
  )
}

const LABEL = 'text-sm font-semibold text-text-2'
const HIDDEN_PART_TEXT = "Part of this isn't shown here. Allow says yes to all of it, also the part you can't see."
const isHiddenNote = (note: string | undefined): boolean => note?.startsWith(PERMISSION_HIDDEN_PREFIX) === true

/** The whole text in a box that scrolls; its end stands under it when the box does not show all of it. */
function CodeBox({ label, testId, text, tail }: { label: string; testId: string; text: string; tail?: string }) {
  const [box, showsAll] = useShowsAll<HTMLPreElement>()
  return (
    <div>
      <p className={cn('mt-2', LABEL)}>{label}</p>
      <pre
        ref={box}
        data-testid={testId}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box must be reachable by keyboard
        tabIndex={0}
        className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] break-all rounded-button bg-surface-2 p-2 font-mono text-sm text-text"
      >
        {text}
      </pre>
      {tail !== undefined && !showsAll ? <TailLine body={tail} /> : null}
    </div>
  )
}

/** A text for a person, after what it is: three lines of it, and where the rest stands. */
function PersonText({ label, text }: { label: string; text: string }) {
  const [box, showsAll] = useShowsAll<HTMLParagraphElement>()
  return (
    <div className="mt-2 text-sm text-text">
      <p ref={box} data-testid="permission-message" className="line-clamp-3 [overflow-wrap:anywhere]">
        <span className="text-text-2">{label}:</span> {shownCode(text)}
      </p>
      {showsAll || text.length < 80 ? null : <p className="text-text-2">… more in Details</p>}
    </div>
  )
}

/** A note of the protocol's in plain words: the stored one is compared word for word, so only the drawing changes. */
const noteInWords = (note: string, allowable: boolean): string =>
  isHiddenNote(note) && allowable
    ? HIDDEN_PART_TEXT
    : note === PERMISSION_OLD_CLIENT_WARNING
      ? "Your agent's program is old, so part of this may be missing here."
      : note === PERMISSION_REPEAT_WARNING
        ? 'An answer from here could reach another question. Please answer this one on your Mac.'
        : note

/** The exact command or call for the box in Details. */
function callBox(card: CardT) {
  const command: ShownCommand | null = exactCommand(card)
  const body = card.body ?? ''
  // an older bridge's too-long card carries a placeholder sentence, not the call: never shown as if it were the call
  const showable = body !== '' && body !== PERMISSION_TOO_LONG_BODY && body !== LEGACY_TOO_LONG_BODY
  // a command from the hook is bound as its text, not as JSON: the call is the command
  const isCommand =
    command !== null || (showable && toolOf(card) === 'Bash' && body.trim() !== '' && !body.trimStart().startsWith('{'))
  const box = {
    label: isCommand ? 'The exact command: what your Mac is told to do' : 'The exact call',
    text: command ? command.text : revealHidden(body),
    ...(showable ? { tail: command ? command.raw : body } : {}),
  }
  return { command, isCommand, box }
}

/** What Details opens in place: the exact call, the agent's own words about it, and the choices that are not one of the four buttons. */
function Details({
  card,
  id,
  other,
  hash,
  now,
  busy,
  said,
  sessionRules,
  covers,
  alwaysShown,
  onAllowSession,
  onDenyWithNote,
}: Props & {
  id: string
  /** The name of the agent that asks, when it is not Claude. */
  other: string | undefined
  /** The explanation is the sentence on the face, so it is not said again here. */
  said: boolean
  sessionRules: SessionRuleT[] | null
  /** What Always Allow keeps, exactly. */
  covers: ReturnType<typeof coversParts>
}) {
  // closing this moves what lies under it: the second tap of a double tap must not reach that (lib/ghostTap.ts)
  useLayoutEffect(() => () => dropTaps(), [])
  const tool = toolOf(card)
  const { command, isCommand, box } = callBox(card)
  const opens = permissionOpensOf(card)
  const summary = card.fields.find((f) => f.key === 'summary')?.value
  const agent = [summary, command?.description ?? undefined].filter((t): t is string => Boolean(t?.trim()))
  const quotes = [...new Set(agent.map(agentQuote))]
  const shown = explainShown(card.explain, card.created_at, now)
  return (
    <section id={id} aria-label="Details" data-testid="permission-details" className="space-y-2 text-sm">
      <CodeBox testId="permission-call" {...box} />
      {opens ? (
        <div data-testid="permission-opens-exact">
          <p className={LABEL}>What a yes opens, this one time</p>
          {opens.places.map((p) => (
            <p key={`${p.how} ${p.path}`} className="mt-1 text-text [overflow-wrap:anywhere]">
              {p.how === 'write' ? 'Read and change' : 'Read'}:{' '}
              <code className="font-mono">{revealHidden(p.path)}</code>
            </p>
          ))}
        </div>
      ) : null}
      {!isCommand && tool !== null ? (
        <p data-testid="permission-tool" className="text-text-2 [overflow-wrap:anywhere]">
          Tool: <code className="font-mono">{revealHidden(permissionVisibleText(tool))}</code>
        </p>
      ) : null}
      {isHiddenNote(card.warning) ? (
        <p className="text-text-2 [overflow-wrap:anywhere]">{revealHidden(card.warning ?? '')}</p>
      ) : null}
      {summary !== undefined || quotes.length > 0 ? (
        <div data-testid="permission-summary">
          <p className={LABEL}>What {other ?? 'your agent'} says about it</p>
          {quotes.length === 0 ? <p className="mt-1 italic text-text-2">{NO_DESCRIPTION_TEXT}</p> : null}
          {quotes.map((q) => (
            <p key={q} className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-text [overflow-wrap:anywhere]">
              {q}
            </p>
          ))}
        </div>
      ) : null}
      {shown.kind === 'ready' && !shown.explain.mismatch ? (
        <p data-testid="permission-explain" className="text-text-2 [overflow-wrap:anywhere]">
          <span
            data-testid="permission-explain-chip"
            className="mr-1.5 inline-block rounded-full border border-line px-2 py-0.5 text-xs font-semibold"
          >
            {shown.explain.tag}
          </span>
          {said ? null : revealHidden(shown.explain.sentence)}
        </p>
      ) : null}
      {command?.notes.map((note) => (
        <p key={note} data-testid="permission-command-note" className="text-text-2">
          {note}
        </p>
      ))}
      {card.asked_why && PERMISSION_ASKED_WHY_TEXT[card.asked_why] ? (
        <p data-testid="permission-asked-why" className="text-text-2">
          {PERMISSION_ASKED_WHY_TEXT[card.asked_why]}
        </p>
      ) : null}
      {covers ? (
        <p data-testid="permission-always-exact" className="text-text-2 [overflow-wrap:anywhere]">
          Always Allow covers <Covers parts={covers} />
          {alwaysShown?.scope === 'main' ? ', for the main agent' : ''}.
        </p>
      ) : null}
      {sessionRules && onAllowSession ? (
        <SessionButton rules={sessionRules} busy={busy} onClick={onAllowSession} />
      ) : null}
      {card.deny_note && onDenyWithNote ? (
        <DenyNote cardId={card.id} hash={hash} other={other} busy={busy} onSend={onDenyWithNote} row={PHONE_CHOICE} />
      ) : null}
      <p className="font-mono text-xs text-text-2" data-testid="card-expiry">
        Expires {formatExpiry(new Date(cardExpiryMs(card)).toISOString(), now)} if untouched
      </p>
    </section>
  )
}

/** "every command starting with `zip`", from the checked rules. */
function Covers({ parts }: { parts: NonNullable<ReturnType<typeof coversParts>> }) {
  return parts.map((part, i) => (
    <Fragment key={part.code}>
      {i === 0 ? '' : i === parts.length - 1 ? ' and ' : ', '}
      {part.lead}
      <code className="font-mono">{revealHidden(part.code)}</code>
    </Fragment>
  ))
}

/**
 * "Deny and tell your agent why": a small link under the buttons (plain Deny stays one tap). It opens a box for a few words, which go to the agent
 * in the hook's deny answer so it learns what to do instead. Only on a card the hook raised (`deny_note`): a channel-relay verdict has
 * no room for words. The box holds at most PERMISSION_DENY_NOTE_MAX characters; what is sent is the cleaned text, or a plain Deny
 * when nothing is left. The words are kept for this card and this call only (answerDrafts.ts), and the card and its sheet share them.
 */
function DenyNote({
  cardId,
  hash,
  other,
  busy,
  onSend,
  row,
}: {
  /** The phone's row look for the closed link. */
  row?: string
  cardId: string
  hash: string
  other: string | undefined
  busy: boolean
  onSend: (note: string | undefined) => void
}) {
  const [{ open, text }, onDraft] = useAnswerDraft(cardId, hash)
  const setOpen = (v: boolean) => onDraft(() => ({ open: v }))
  if (!open)
    return (
      <div className="mt-2">
        <Button variant="ghost" className={row} disabled={busy} onClick={() => setOpen(true)}>
          Deny and tell {other ?? 'your agent'} why
        </Button>
      </div>
    )
  return (
    <div className="mt-2" data-testid="deny-note">
      <Textarea
        aria-label={`Note for ${other ?? 'Claude'}`}
        placeholder={`Tell ${other ?? 'Claude'} what to do instead (optional)`}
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

// A call Claude gave no description for (empty, or only spaces) says so, never a bare heading. The protocol already shows a
// line break or tab as a mark (⏎ ⇥) and an invisible character as [U+XXXX], so any other value has something to show.
const NO_DESCRIPTION_TEXT = 'No description given'
/** The rules behind "Allow this until your agent restarts", checked again here and each for this card's own tool; null when there is none to show. The rules are Claude Code's own text. The owner signs the hash of exactly these. */
export function sessionRulesShown(card: CardT): SessionRuleT[] | null {
  const rules = cleanSessionRules(card.session_allow?.rules)
  const tool = (card.payload as { tool_name?: unknown } | null | undefined)?.tool_name
  return rules && typeof tool === 'string' && rules.every((r) => r.tool === tool) ? rules : null
}

/**
 * What the Always allow button shows and signs, or null when there is none: the same rules (checked again here), the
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
    words: 'Always Allow',
    warning: alwaysToolWarning(rules),
  }
}

/** The rule can be wider than this one call, so the button says what it covers. No words for it: no button. */
function SessionButton({ rules, busy, onClick }: { rules: SessionRuleT[]; busy: boolean; onClick: () => void }) {
  const covers = coversParts(rules)
  if (!covers) return null
  return (
    <AnswerButton
      variant="outline"
      className={cn(PHONE_CHOICE, '[overflow-wrap:anywhere]')}
      disabled={busy}
      onClick={onClick}
      data-card-session=""
    >
      <span className="flex min-w-0 flex-col gap-1">
        <span>Allow this until your agent restarts</span>
        <span className="font-normal text-text-2">
          Covers <Covers parts={covers} />.
        </span>
      </span>
    </AnswerButton>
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
