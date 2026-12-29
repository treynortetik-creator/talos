// CardView (spec 8.4): the approval card. It recomputes the hash from exactly what it renders, refuses to show buttons
// for an altered or expired card, supports inline edit (edited_hash), revise, "Always allow" for a send kind, and
// collapses to one line after a decision. The owner's signed tap is the whole approval (owner ruling 2026-11-14).
import {
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type AlwaysKind,
  ASK_AGAIN_CARD_TEXT,
  ASK_AGAIN_TEXT,
  type AttachmentRefT,
  alwaysKindOffered,
  alwaysToolHash,
  type CardT,
  cardExpiryMs,
  cardOffersAlways,
  type DialogTabAnswerT,
  type Host,
  isAgentCardKind,
  isAlwaysKind,
  isBodyEditable,
  type SessionRuleT,
  SIGNIN_CODE_FIELD,
  sessionRulesHash,
  TRY_AGAIN_TEXT,
} from '@talos-app/protocol'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useInRouterContext, useLocation } from 'react-router'
import { announce } from '../../lib/announce.ts'
import { ANNOUNCE, SOURCE } from '../../lib/announceText.ts'
import { NoAnswerError, NotSentError, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { HttpError } from '../../lib/http.ts'
import { startTyping } from '../../lib/keyboardViewport.ts'
import { macSpellCheck } from '../../lib/native/macSpellCheck.ts'
import { claimNativeApprove } from '../../lib/nativePush.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { cn } from '../../ui/cn.ts'
import { IconAlert, IconClip } from '../../ui/icons.tsx'
import { Button, Textarea } from '../../ui/index.ts'
import { StatusDot } from '../../ui/StatusDot.tsx'
import type { CardViewProps } from '../contracts.ts'
import { useThreadAgent } from '../thread-sessions/threadAgent.ts'
import { answeredSaid, choiceLabel, quoted } from './announceAnswer.ts'
import {
  type AnswerDraft,
  forgetAnswerDraft,
  loadAnswerDraft,
  updateAnswerDraft,
  useAnswerDraft,
} from './answerDrafts.ts'
import { macApproved, PushApprovedLine, primaryLook } from './approveParts.tsx'
import { armToken, spendArm, takeArm, useArmedCard } from './arm.tsx'
import { CardBody } from './CardBody.tsx'
import { DestinationRows } from './CardDestination.tsx'
import { CardFieldList, splitDetailFields } from './CardFieldList.tsx'
import { MenuItem, OverflowMenu } from './CardOverflowMenu.tsx'
import { DialogCard, dialogFolded } from './DialogCard.tsx'
import { loadEditDraft, saveEditDraft } from './editDrafts.ts'
import { KindIcon } from './KindIcon.tsx'
import {
  awaitingConfirmation,
  COUNTDOWN_WINDOW_MS,
  canTryAgain,
  collapseLine,
  countdown,
  type EditDraft,
  editedHashFor,
  editsFromDraft,
  expiredReasonLine,
  FAILED_IN_DETAILS,
  failureReason,
  isAltered,
  isDeleteCard,
  isExpiredNow,
  isFailure,
  killRefuses,
  kindLabel,
  renderedHash,
  shownKillLabel,
} from './logic.ts'
import { alwaysToolShown, PermissionCardLive, sessionRulesShown } from './PermissionCard.tsx'
import { isPlainYes, namesItsButtons, PhoneCardButtons, usePhoneCard } from './phoneCard.tsx'
import { cardShownTitle } from './phonePermission.ts'
import { pushApproveFallbackLine, runPushApprove } from './pushApprove.ts'
import { sendWithFiles, useQuestionFiles } from './QuestionFiles.tsx'
import { plainSchedule, ScheduleFace, ScheduleRest, shownWarning } from './ScheduleFace.tsx'
import { SecretCard } from './SecretCard.tsx'
import { ThemePreview, themeOfCard } from './ThemePreview.tsx'
import { useUnsentLine, YOUR_ANSWER } from './unsentAnswer.ts'
import { useFocusStatusOnResolve } from './useFocusStatusOnResolve.ts'
import { usePutBack } from './usePutBack.ts'
import { copyText, formatExpiry, prefersReducedMotion, revealHidden, useRelayNow } from './util.ts'

const NO_ANSWER_COPY = "Didn't hear back. Check whether it ran before trying again."

/**
 * The second button on a live card of a send kind (always-allow.ts): what it allows from now on. A table, so each kind reads
 * right ("Always allow publishing", not "publishs").
 */
export const ALWAYS_ALLOW_LABEL: Record<AlwaysKind, string> = {
  email: 'Always allow emails',
  message: 'Always allow messages',
  deploy: 'Always allow deploys',
  publish: 'Always allow publishing',
  purchase: 'Always allow purchases',
  push: 'Always allow pushing code',
  generic: 'Always allow approvals',
  schedule: 'Always allow schedule changes',
  config: 'Always allow settings changes',
}

/** The longest revision note the signed card.resolve frame takes. */
const REVISE_NOTE_MAX = 2000

/** Shown when a high-risk card was answered from a notification (error `open_in_app`). */
export const OPEN_IN_APP_COPY = 'This card is approved in the app, not from a notification.'
/** An older relay or Mac that still asks for the confirmation step this app no longer has (two old error codes). */
export const OLDER_STEP_COPY = 'Your Talos server or your Mac is older than this app. Update Talos, then try again.'

export function errorCopy(e: unknown, agent: string, host: Host | null): string {
  if (e instanceof NoAnswerError) return NO_ANSWER_COPY
  if (e instanceof TalosClientError) {
    switch (e.code) {
      case 'card_expired':
        return 'This card expired. Nothing ran.'
      case 'card_not_pending':
        return 'This card was already decided.'
      case 'card_hash_mismatch':
        return "This card changed after it was drafted. Don't approve it."
      case 'card_edit_forbidden':
        return "This card doesn't allow that edit."
      case 'open_in_app':
        return OPEN_IN_APP_COPY
      // no relay or Mac of this release sends these two; an older one may still
      case 'stepup_required':
      case 'stepup_invalid':
        return OLDER_STEP_COPY
      case 'mac_offline':
        return placeWords(`${agent}'s Mac is offline. Try again when it is back.`, host)
      default:
        // The relay's own sentence says more than the code. A bare `internal` is the relay failing without saying how
        // (a deploy mid-tap): the outcome is unknown, so it reads like silence. Other bare codes name themselves.
        if (e.code === 'internal' && (!e.message || e.message === e.code)) return NO_ANSWER_COPY
        return e.message && e.message !== e.code ? e.message : `Something went wrong (${e.code}).`
    }
  }
  if (e instanceof HttpError) {
    const code = (e.body as { error?: unknown } | undefined)?.error
    if (code === 'stepup_invalid' || code === 'stepup_required') return OLDER_STEP_COPY
    return `Something went wrong (${e.status}).`
  }
  if (e instanceof TypeError) return "Couldn't reach the server. Check your connection and try again."
  return 'Something went wrong.'
}

/** The longest edited body the protocol accepts (card-edits.ts). */
const EDIT_BODY_MAX = 20_000

/** How long the card is on screen before an Approve tap starts its flow. */
const ARM_DELAY_MS = 350

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** The words of the primary button the owner pressed, for the spoken "Answered: ..." note. */
function pressedWords(
  card: CardT,
  opts: { always?: true; session?: true; tool?: true },
  alwaysLabel: string | null,
  sessionShown: readonly SessionRuleT[] | null,
  toolWords: string | null,
): string {
  if (opts.tool && toolWords) return toolWords
  if (opts.session && sessionShown) return 'Allow for this session'
  return opts.always && alwaysLabel ? alwaysLabel : card.primary_label
}

export { CardViewWithReview as CardView }

/** "Have Main take it": the card for messages a thread's agent did not take (bridge router/thread-offers.ts). */
const offeredThread = (card: CardT): string | undefined => {
  const lead = (card.payload as { thread_offer?: { lead?: unknown } } | null | undefined)?.thread_offer?.lead
  return typeof lead === 'string' ? lead : undefined
}
const offersMain = (card: CardT) => offeredThread(card) !== undefined

/**
 * Main is Claude and never answers for another agent. A Mac on an older Talos does not know that and still makes the card, so in such a
 * thread it says only that the messages wait, with the card's other button.
 */
function MainOffer(props: CardViewProps) {
  const { card } = props
  const other = useThreadAgent(offeredThread(card))
  const client = useTalosClient()
  const [state, setState] = useState<'open' | 'busy' | 'sent' | 'failed'>('open')
  if (!other) return <CardView {...props} />
  const kill = async () => {
    setState('busy')
    try {
      await client.resolveCard(card.id, { action: 'kill', payloadHash: renderedHash(card) })
      setState('sent')
    } catch {
      setState('failed')
    }
  }
  return (
    <article className="rounded-card border border-line bg-surface p-4" data-testid="offer-other-agent">
      <p className="m-0 text-sm">{other.name} can’t answer right now. Your messages wait in this thread.</p>
      {state !== 'sent' && (
        <Button variant="outline" className="mt-3" disabled={state === 'busy'} onClick={() => void kill()}>
          {revealHidden(card.kill_label)}
        </Button>
      )}
      {state === 'failed' && (
        <p role="alert" className="m-0 mt-2 text-sm text-danger">
          That didn’t go through. Try again.
        </p>
      )}
    </article>
  )
}

// A notification can open the existing note field. Sending it still takes a press on the card.
function ReplyFromNotification({
  id,
  hash,
  field,
  open,
}: {
  id: string
  hash: string
  field: React.RefObject<HTMLTextAreaElement | null>
  open: boolean
}) {
  const { pathname, search, key } = useLocation()
  const focused = useRef<string | null>(null)
  useEffect(() => {
    if (pathname !== `/card/${id}` || search !== '?reply=1' || focused.current === key) return
    if (!open) return updateAnswerDraft(id, hash, () => ({ open: true }))
    focused.current = key
    startTyping(field.current)
  }, [pathname, search, key, id, hash, open, field])
  return null
}

function CardViewWithReview(props: CardViewProps) {
  if (props.card.kind === 'secret') return <SecretCard key={props.card.id} {...props} />
  if (props.card.state === 'pending' && offersMain(props.card)) return <MainOffer key={props.card.id} {...props} />
  // keyed: another card in the same place gets buttons, drafts and state of its own
  return <CardView key={props.card.id} {...props} />
}

function CardView({
  card,
  threadName,
  highlighted,
  armPrimary,
  inline = true,
  onAnswering,
  ownThread = false,
}: CardViewProps) {
  const host = useHost()
  const client = useTalosClient()
  const agent = useTalos((s) => s.config?.agent.name ?? 'Talos')
  // The relay's clock: `expires_at` is its time, and a phone clock minutes off must not expire a live card (or keep a dead one).
  const now = useRelayNow(card.state === 'pending' ? 1000 : 30_000)
  const rootRef = useRef<HTMLElement>(null)
  const titleId = useId()
  const phone = usePhoneCard()
  const plainYes = phone && isPlainYes(card.kind)
  const allowShown = plainYes && !namesItsButtons(card.kind) ? 'Allow' : revealHidden(card.primary_label)

  const altered = useMemo(() => isAltered(card), [card])
  const hash = useMemo(() => renderedHash(card), [card])
  const expired = isExpiredNow(card, now)
  const reasonLine = expiredReasonLine(card, host)
  // Keep the sender's own words until the Mac confirms or the relay puts the card back.
  const [pressed, setPressed] = useState<'primary' | 'kill' | 'revise' | null>(null)
  const hidden = usePrivateDetailsHidden()
  const decided = pressed !== null
  const live = card.state === 'pending' && !altered && !expired
  const sending = decided && (live || awaitingConfirmation(card))
  const line = sending ? null : collapseLine(card, { agent, nowMs: now, host })
  // a dialog card has a line from the tap on, but its status button only once it is answered
  useFocusStatusOnResolve(rootRef, (card.kind === 'dialog' ? dialogFolded(card) : Boolean(line)) && !altered)

  const [editing, setEditing] = useState(() => loadEditDraft(card.id) !== undefined)
  const [draft, setDraft] = useState<EditDraft>(() => loadEditDraft(card.id) ?? { fields: {}, body: undefined })
  // keep the unsent edit across a Back/Forward that unmounts this card; Cancel edit and a sent answer forget it
  useEffect(() => {
    saveEditDraft(card.id, editing ? draft : null)
  }, [card.id, editing, draft])
  // the unsent revision note, kept like a question card's answers: for this card as it reads now, until an answer went
  const [{ open: reviseOpen, text: note, unsent }, onAnswerDraft] = useAnswerDraft(card.id, hash)
  const setReviseOpen = (open: boolean) => onAnswerDraft(() => ({ open }))
  const noteRef = useRef<HTMLTextAreaElement>(null)
  const routed = useInRouterContext()
  const settled = card.state !== 'pending'
  useEffect(() => {
    if (settled) forgetAnswerDraft(card.id)
  }, [card.id, settled])
  const [menuOpen, setMenuOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  useQuestionFiles(client, card)
  const [failed, setError] = useState<string | null>(null)
  const unsentLine = useUnsentLine(unsent)
  const error = failed ?? unsentLine
  const pressedLabel = useRef(YOUR_ANSWER) // what the last press was, for that line
  const [copied, setCopied] = useState(false)
  const [pulse, setPulse] = useState(false)
  // Approved straight from a high-risk card's notification Approve (pushApprove.ts): once the Mac says yes, the card also says
  // "Approved" and its title. Until then it reads "Sending…" like any other tap (the relay taking the frame is not the yes).
  // No card approval has an Undo today, so none is offered here.
  const [pushApproved, setPushApproved] = useState(false)
  // What the owner had typed when the answer went, for a card that comes back: an edited draft must not offer the unedited text.
  const typed = useRef<{ hash: string; editing: boolean; draft: AnswerDraft } | null>(null)
  usePutBack(card.id, () => {
    if (decided) {
      const was = typed.current?.hash === hash ? typed.current : null // words for a card that changed since stay gone
      if (was?.editing) setEditing(true)
      onAnswerDraft(() => ({ ...was?.draft, unsent: pressedLabel.current })) // it left this device and came back unanswered
    }
    onAnswering?.(false) // handed back: it is no longer being answered here (the thread must not move for it later)
    setPressed(null)
    setPushApproved(false)
  })
  // Asks for focus on the primary button once it is enabled again (after a notification Approve that only arms the card).
  const [focusAsk, setFocusAsk] = useState(0)
  // A notification Approve is waiting for the page to be able to sign (a tap that launched the app).
  const [pushWaiting, setPushWaiting] = useState(false)
  // Ask again on an expired card (owner call O2), Try again on a failed one: one ordinary message to the card's thread, no new frame.
  const [ask, setAsk] = useState<
    { kind: 'idle' } | { kind: 'sending' } | { kind: 'sent' } | { kind: 'queued' } | { kind: 'failed'; text: string }
  >({ kind: 'idle' })

  useEffect(() => {
    if (!highlighted) return
    rootRef.current?.scrollIntoView?.({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    setPulse(true)
    const t = setTimeout(() => setPulse(false), 1200)
    return () => clearTimeout(t)
  }, [highlighted])

  // An Approve tap from a push: once, and only for a card that is still live and as rendered (live = pending, unaltered,
  // unexpired). Without the shell's one-time token it only puts focus on the card's button: nothing is sent until the owner
  // taps it here. With one (an Approve iOS delivered for a TALOS_CARD notification), pushApprove.ts decides whether this page
  // signs and sends the approval at once: a plain high-risk card that still matches what the notification showed. Anything
  // else is only focused, as before. The card is on screen for a moment first, and the check is made again when the moment is
  // up, so a card that changed or expired in between is left alone.
  const armedInMemory = useArmedCard() === card.id
  const armedOnce = useRef(false)
  const latest = useRef<{ live: boolean; busy: boolean } | null>(null)
  useEffect(() => {
    if (armedInMemory && !live) spendArm(card.id) // a card that is not live is never armed
    if (!(armPrimary || armedInMemory) || armedOnce.current || !live) return
    const t = setTimeout(() => {
      armedOnce.current = true // spent when it fires, so a StrictMode double-mount still arms once
      // A notification Approve's arm stays until its run has decided (pushApprove.ts spends it then), so a view mounted while
      // it waits joins the same run. Any other arm is spent at the store now, so a second CardView for this card (a sheet)
      // or a later visit does not re-arm.
      const token = armToken(card.id)
      if (!token) takeArm(card.id)
      const now = latest.current
      if (!now?.live || now.busy) {
        // this visit cannot run it, so no later one may: a token arm belongs to the visit the tap opened
        if (token) spendArm(card.id, token)
        return
      }
      if (token) return void pushApproveRef.current(token)
      rootRef.current?.querySelector<HTMLElement>('[data-card-primary]')?.focus()
    }, ARM_DELAY_MS)
    return () => clearTimeout(t)
  }, [armPrimary, armedInMemory, live, card.id])

  useEffect(() => {
    if (focusAsk > 0 && !busy) rootRef.current?.querySelector<HTMLElement>('[data-card-primary]')?.focus()
  }, [focusAsk, busy])

  const edits = useMemo(() => (editing ? editsFromDraft(card, draft) : null), [editing, card, draft])
  const editedHash = useMemo(() => (edits ? editedHashFor(card, edits) : null), [card, edits])
  const bodyEditable = isBodyEditable(card)
  const hasEditable = card.allow_edit && (card.fields.some((f) => f.editable) || bodyEditable)

  // An answer went. The unsent words go with it, also when the owner left the thread while it was on its way.
  const sent = (action: 'primary' | 'kill' | 'revise') => {
    typed.current = { hash, editing, draft: loadAnswerDraft(card.id, hash) }
    setPressed(action)
    forgetAnswerDraft(card.id, hash)
  }

  const clearErrors = () => {
    setError(null)
    if (unsent !== null) onAnswerDraft(() => ({ unsent: null }))
  }

  // `said` is what the screen-reader announcer says once the answer went (a failure shows in the card's own alert instead);
  // `label` is the button, for the line that says the press did not get through.
  const run = async (said: string, fn: () => Promise<unknown>, label?: string) => {
    pressedLabel.current = label === undefined ? YOUR_ANSWER : quoted(label)
    setBusy(true)
    clearErrors()
    onAnswering?.(true)
    try {
      if ((await fn()) !== false) announce(said, SOURCE.card(card.id))
      else onAnswering?.(false)
    } catch (e) {
      onAnswering?.(false)
      // only when it never left this device: otherwise nobody here knows what became of it
      if (e instanceof NotSentError) onAnswerDraft(() => ({ unsent: pressedLabel.current }))
      else setError(errorCopy(e, agent, host))
    } finally {
      setBusy(false)
    }
  }

  // "Always allow" is offered only on an action card that offers it (cardOffersAlways: never a question, a permission card or a trust-key settings card), and only by a bridge that reads it (an older one would approve
  // this card and ignore the rest). Without the feature the card is unchanged.
  // (the send kinds need always-allow/1; the newer kinds need always-allow/2, which an older bridge does not say)
  const alwaysOffered = useTalos((s) => alwaysKindOffered(s.presence.features, card.kind))
  const alwaysLabel =
    alwaysOffered && cardOffersAlways(card) && isAlwaysKind(card.kind) ? ALWAYS_ALLOW_LABEL[card.kind] : null

  const sessionShown = card.kind === 'permission' ? sessionRulesShown(card) : null
  // "Always allow" on a permission card's tool rule: only a bridge that says it keeps them, and a card whose offer and scope pass the checks
  const toolsOffered = useTalos((s) => s.presence.features?.includes(ALWAYS_ALLOW_TOOLS_FEATURE) ?? false)
  const tool = card.kind === 'permission' && toolsOffered ? alwaysToolShown(card, threadName) : null
  const primary = (opts: { always?: true; session?: true; tool?: true } = {}) => {
    const label = revealHidden(pressedWords(card, opts, alwaysLabel, sessionShown, tool?.words ?? null))
    return run(
      answeredSaid(label),
      async () => {
        // the card may have run out while it sat on screen: an expired card is never sent
        if (isExpiredNow(card, Date.now() + (client.store.getState().clockOffset ?? 0))) {
          setError('This card expired, so this tap was not sent.')
          return false
        }
        if (edits?.body !== undefined && edits.body.length > EDIT_BODY_MAX) {
          setError(
            `The message body is too long: ${edits.body.length.toLocaleString('en-US')} characters, and the limit is 20,000. Shorten it by ${(edits.body.length - EDIT_BODY_MAX).toLocaleString('en-US')} characters, then send again.`,
          )
          return false
        }
        await client.resolveCard(card.id, {
          action: 'primary',
          payloadHash: hash,
          ...(edits && editedHash ? { edited: edits, editedHash } : {}),
          ...(opts.always && alwaysLabel ? { always: true as const } : {}),
          // the owner signs the hash of the rules the button showed (never a hash of anything else), next to `session`
          ...(opts.session && sessionShown
            ? { session: true as const, sessionHash: sessionRulesHash(sessionShown) }
            : {}),
          // the Always allow button: the same session tap, plus the hash of the rules and the scope its words named
          ...(opts.tool && tool && sessionShown
            ? {
                session: true as const,
                sessionHash: sessionRulesHash(sessionShown),
                always: true as const,
                alwaysHash: alwaysToolHash(tool.rules, tool.scope),
              }
            : {}),
        })
        setEditing(false)
        sent('primary')
      },
      label,
    )
  }
  latest.current = { live: live && !decided, busy }
  // A notification Approve with the shell's token. The card is read again from the store at each step (pushApprove.ts), and
  // what is signed is the hash of that copy: the plain primary, no edit, no "Always allow", no session rule.
  const approveFromPush = async (nonce: string) => {
    const store = client.store
    // the button really pressed last, for the line that says a press did not get through, wherever it was pressed
    pressedLabel.current = quoted(allowShown)
    // the buttons wait while the run does (it may wait for the page to be able to sign), so a tap cannot race it
    setBusy(true)
    setPushWaiting(true)
    clearErrors()
    onAnswering?.(true)
    const o = await runPushApprove(nonce, card.id, {
      claim: (n, id) => claimNativeApprove(n, id),
      card: () => store.getState().cards.find((c) => c.id === card.id),
      config: () => store.getState().config,
      nowMs: () => Date.now() + (store.getState().clockOffset ?? 0),
      canSign: () => store.getState().connection === 'online' && store.getState().devicePinned,
      subscribe: (cb) => store.subscribe(cb),
      send: (payloadHash) => client.resolveCard(card.id, { action: 'primary', payloadHash }),
      decided: () => spendArm(card.id, nonce),
    })
    setPushWaiting(false)
    setBusy(false)
    if (o.kind === 'sent') {
      sent('primary')
      setPushApproved(true)
      announce(answeredSaid(revealHidden(card.primary_label)), SOURCE.card(card.id))
      return
    }
    onAnswering?.(false)
    // never left the phone (not ready in time, the shell could not be asked, offline, not confirmed, the key could not be
    // read or used): armed for a manual tap, with a line saying so
    const unsent =
      o.kind === 'fallback' ||
      (o.kind === 'failed' && (o.error instanceof NotSentError || !(o.error instanceof TalosClientError)))
    if (o.kind === 'failed' && !unsent) return setError(errorCopy(o.error, agent, host))
    if (unsent) setError(pushApproveFallbackLine(allowShown))
    setFocusAsk((n) => n + 1)
  }
  const pushApproveRef = useRef(approveFromPush)
  pushApproveRef.current = approveFromPush
  const killLabel = revealHidden(shownKillLabel(card.kill_label))
  // the words on the button the person pressed: on a phone a permission card and a plain yes/no card say "Deny", whatever the card calls it (not a schedule)
  const killShown =
    phone && (card.kind === 'permission' || plainYes) && !namesItsButtons(card.kind) ? 'Deny' : killLabel
  const kill = () =>
    run(
      answeredSaid(killLabel),
      async () => {
        await client.resolveCard(card.id, { action: 'kill', payloadHash: hash })
        sent('kill')
      },
      killShown,
    )
  // "Deny with a note" on a permission card: the same kill, with the owner's words signed in `note` (none: a plain kill)
  const killWithNote = (note: string | undefined) =>
    run(
      answeredSaid(killLabel),
      async () => {
        await client.resolveCard(card.id, { action: 'kill', payloadHash: hash, ...(note ? { note } : {}) })
        sent('kill')
      },
      killShown,
    )
  // a button of a needs-you dialog card; the login card's one button carries no index
  const choose = (choice: number | null, text?: string, files?: AttachmentRefT[]) =>
    run(
      answeredSaid(choiceLabel(card, choice)),
      async () => {
        await sendWithFiles(client, card, files ?? [], () =>
          client.resolveCard(card.id, {
            action: 'primary',
            payloadHash: hash,
            ...(choice === null ? {} : { choice }),
            // a question's free-text option: the owner's words, signed with the rest of the frame
            ...(text === undefined ? {} : { text }),
            ...(files?.length ? { attachments: files } : {}),
          }),
        )
        sent('primary')
      },
      text === undefined ? choiceLabel(card, choice) : undefined,
    )
  // a sign-in card's Send: the code is the card's one edit, so it is inside what the owner's key signs
  const signIn = (code: string) =>
    run(answeredSaid(revealHidden(card.primary_label)), async () => {
      const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: code }] }
      await client.resolveCard(card.id, {
        action: 'primary',
        payloadHash: hash,
        edited,
        editedHash: editedHashFor(card, edited),
      })
      sent('primary')
    })
  // a card of several questions: every choice in one signed resolve
  const answerAll = (answers: DialogTabAnswerT[]) =>
    run(answeredSaid('your answers'), async () => {
      await client.resolveCard(card.id, { action: 'primary', payloadHash: hash, answers })
      sent('primary')
    })
  const revise = () => {
    if (note.trim().length > REVISE_NOTE_MAX) {
      setError(`That note is too long. Keep it to ${REVISE_NOTE_MAX.toLocaleString('en-US')} characters or fewer.`)
      return
    }
    return run(ANNOUNCE.revisionSent, async () => {
      await client.resolveCard(card.id, { action: 'revise', payloadHash: hash, note: note.trim() })
      sent('revise')
    })
  }

  const label = kindLabel(card)
  const showThread = !ownThread || (hidden && live)
  const header = (
    <div className="flex items-center gap-2 text-sm text-text-2">
      <KindIcon card={card} />
      <span className="text-xs font-semibold uppercase tracking-[var(--tracking-caps)]">
        {label}
        {showThread && <span data-mask={live ? undefined : true}> · {threadName}</span>}
      </span>
      <span className="ml-auto flex items-center gap-1">
        {live && !decided ? (
          // A solid accent pill rather than a warn-coloured Badge, so the card that needs you stands out from a status badge.
          <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-pill bg-accent px-2 py-0.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-on-accent">
            <StatusDot shape="solid" size={8} />
            Needs you
          </span>
        ) : null}
      </span>
    </div>
  )

  // A card that ran out of time unseen (past `expires_at`, or the relay already marked it expired).
  // Ask again only on a card the agent itself minted: it can re-issue that one. A card the bridge made has no agent behind it,
  // but for a permission question the bridge says can be asked again: its time ran out and the agent can make that call again.
  const ranOut = card.kind === 'permission' && card.state === 'expired' && card.reason === 'timeout_ask_again'
  const lapsed =
    ranOut ||
    (isAgentCardKind(card.kind) && (expired || card.state === 'expired' || card.resolution?.action === 'expired'))
  const failure = isFailure(card)
  const reason = failureReason(card)
  const retry = !lapsed && canTryAgain(card)
  const askAgain = async () => {
    if (ask.kind === 'sending') return
    setAsk({ kind: 'sending' })
    try {
      // A fixed sentence, never the card's title: the title is agent-written (it can derive from outside content) and this
      // message goes out signed as the owner's own words. The Mac tells the agent which cards can be meant (ask-again.ts).
      const r = await client.sendMessage({
        threadId: card.thread_id,
        aboutCard: card.id,
        text: retry ? TRY_AGAIN_TEXT : ranOut ? ASK_AGAIN_TEXT : ASK_AGAIN_CARD_TEXT,
      })
      if (r.state === 'held_unpinned')
        setAsk({ kind: 'failed', text: `This device is not approved yet, so nothing was sent to ${agent}.` })
      else setAsk(r.state === 'queued' ? { kind: 'queued' } : { kind: 'sent' })
    } catch (e) {
      setAsk({
        kind: 'failed',
        text: e instanceof Error && e.message ? e.message : `Could not reach ${agent}. Try again.`,
      })
    }
  }

  // ---- needs-you dialog card (docs/OPTION-C.md): draws every state itself, so it comes before the collapsed line --------
  const shared = { card, header, titleId, rootRef, pulse, hash, now, busy, error }
  if (card.kind === 'dialog')
    return (
      <DialogCard
        {...shared}
        altered={altered}
        decided={decided}
        onChoose={choose}
        onSignIn={signIn}
        onAnswers={answerAll}
      />
    )

  // ---- collapsed (decided / failed / expired / superseded) ------------------------------------------------------
  if (line && !altered) {
    return (
      <article
        ref={rootRef}
        aria-labelledby={titleId}
        data-card-id={card.id}
        data-card-state={expired ? 'expired' : card.state}
        className={cn(
          'incised rounded-card bg-surface p-3 transition-[height] duration-[var(--dur-3)] ease-talos',
          pulse && 'ring-2 ring-accent',
          !inline && 'w-full',
        )}
      >
        <button
          type="button"
          className="flex min-h-11 w-full items-center gap-2 text-left"
          data-card-status=""
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span
            data-testid="collapse-line"
            className={cn('text-sm', failure ? 'text-danger' : 'text-text')}
            aria-live="polite"
          >
            {revealHidden(line)}
          </span>
          <span id={titleId} className="min-w-0 flex-1 truncate text-sm text-text-2">
            {revealHidden(cardShownTitle(card))}
          </span>
        </button>
        {reasonLine ? (
          <p data-testid="expired-reason" className="mt-1 text-sm text-text-2 [overflow-wrap:anywhere]">
            {revealHidden(reasonLine)}
          </p>
        ) : null}
        {reason ? (
          <p data-testid="failure-reason" className="mt-1 text-sm text-text-2 [overflow-wrap:anywhere]">
            {revealHidden(reason)}
          </p>
        ) : null}
        {reason === FAILED_IN_DETAILS ? (
          <Button variant="outline" className="mt-2" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            Details
          </Button>
        ) : null}
        {pushApproved && macApproved(card) ? <PushApprovedLine title={cardShownTitle(card)} /> : null}
        {expanded ? (
          <div className="mt-2 space-y-2 border-t border-line pt-2 text-sm text-text-2">
            {header}
            {card.result && (!reason || reason === FAILED_IN_DETAILS) ? <p>{revealHidden(card.result.text)}</p> : null}
            {card.resolution?.note ? (
              <p className="[overflow-wrap:anywhere]">Note: {revealHidden(card.resolution.note)}</p>
            ) : null}
            <DestinationRows card={card} />
          </div>
        ) : null}
        {lapsed || retry ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {ask.kind === 'sent' || ask.kind === 'queued' ? (
              <p role="status" data-testid="ask-again-status" className="text-sm text-text-2">
                {retry
                  ? ask.kind === 'queued'
                    ? "Queued. It sends when you're back online."
                    : `Asked ${agent} to try again.`
                  : ask.kind === 'queued'
                    ? placeWords(`Queued. ${agent} will ask again when your Mac is back.`, host)
                    : `Asked. ${agent} will send it again.`}
              </p>
            ) : (
              <Button
                variant="outline"
                data-testid={retry ? 'try-again' : 'ask-again'}
                disabled={ask.kind === 'sending'}
                onClick={askAgain}
              >
                {ask.kind === 'sending' ? 'Asking…' : retry ? 'Try again' : 'Ask again'}
              </Button>
            )}
            {ask.kind === 'failed' ? (
              <p role="alert" className="text-sm text-danger">
                {ask.text}
              </p>
            ) : null}
          </div>
        ) : null}
      </article>
    )
  }

  // ---- decision sent, waiting for the Mac -----------------------------------------------------------------------
  if (sending) {
    return (
      <article
        ref={rootRef}
        aria-labelledby={titleId}
        data-card-id={card.id}
        data-card-state="sending"
        className="incised rounded-card bg-surface p-3"
      >
        <p data-testid="collapse-line" role="status" aria-live="polite" className="text-sm text-text">
          {pressed === 'revise'
            ? 'Asking for changes…'
            : pressed !== 'kill'
              ? 'Sending…'
              : killRefuses(card)
                ? 'Stopping…'
                : 'Sending your answer…'}{' '}
          waiting for {agent} to confirm.
        </p>
        <span id={titleId} className="block truncate text-sm text-text-2">
          {revealHidden(cardShownTitle(card))}
        </span>
      </article>
    )
  }

  // ---- altered --------------------------------------------------------------------------------------------------
  if (altered) {
    return (
      <article
        ref={rootRef}
        aria-labelledby={titleId}
        data-card-id={card.id}
        data-card-state="altered"
        className={cn('rounded-card border border-danger bg-surface p-3', pulse && 'ring-2 ring-accent')}
      >
        {header}
        <h3 id={titleId} className="mt-1 text-lg font-medium text-text">
          {revealHidden(card.title)}
        </h3>
        <p role="alert" className="mt-2 text-sm font-medium text-danger">
          ⚠ This card was altered in transit. Don't approve it.
        </p>
      </article>
    )
  }

  // ---- live permission card (docs/CLAUDE-CODE.md C3.2): its own layout, never the generic one ----------------------
  if (card.kind === 'permission')
    return (
      <PermissionCardLive
        {...shared}
        highlighted={highlighted}
        onAllow={() => primary()}
        onAllowSession={() => primary({ session: true })}
        onAlwaysAllow={() => primary({ tool: true })}
        alwaysShown={tool}
        onDeny={kill}
        onDenyWithNote={killWithNote}
      />
    )

  // ---- live pending card ----------------------------------------------------------------------------------------
  const body = card.body ?? ''
  // the whole text a cut schedule body points to reads after the body it continues, so a phone owner reaches the guard and
  // prompt diff first (#1763)
  const { head: headFields, detail: detailFields } = splitDetailFields(card)
  const face = plainSchedule(card)
  const msLeft = cardExpiryMs(card) - now
  const showCountdown = msLeft <= COUNTDOWN_WINDOW_MS
  const primaryText = edits ? `${card.primary_label} edited` : card.primary_label
  const toggleEdit = () => {
    if (editing) {
      setEditing(false)
      setDraft({ fields: {}, body: undefined })
    } else setEditing(true)
  }

  return (
    <article
      ref={rootRef}
      aria-labelledby={titleId}
      data-card-id={card.id}
      data-card-state="pending"
      data-talos-protected=""
      data-payload-hash={hash}
      {...(editedHash ? { 'data-edited-hash': editedHash } : {})}
      className={cn(
        'incised rounded-card bg-surface p-4 transition-shadow duration-[var(--dur-2)] ease-talos',
        pulse && 'ring-2 ring-accent',
        card.risk === 'high' && 'border-warn',
      )}
    >
      {header}
      <div className="mt-1 flex items-start gap-2">
        <h3 id={titleId} className="min-w-0 flex-1 break-words text-lg font-medium text-text">
          {revealHidden(card.title)}
        </h3>
        <OverflowMenu
          title={card.title}
          open={menuOpen}
          onToggle={() => setMenuOpen((v) => !v)}
          onClose={() => setMenuOpen(false)}
        >
          {card.payload !== undefined ? (
            <MenuItem
              onClick={() => {
                setDetailsOpen(true)
                setMenuOpen(false)
              }}
            >
              View details
            </MenuItem>
          ) : null}
          <MenuItem
            onClick={async () => {
              setMenuOpen(false)
              const text = [
                card.title,
                ...card.destination.map((d) => `${d.label}: ${d.value}`),
                editing && bodyEditable ? (draft.body ?? body) : body,
              ]
                .filter(Boolean)
                .join('\n')
              setCopied(await copyText(text))
            }}
          >
            Copy
          </MenuItem>
          {card.allow_revise ? (
            <MenuItem
              onClick={() => {
                flushSync(() => {
                  setReviseOpen(true)
                  setMenuOpen(false)
                })
                startTyping(noteRef.current)
              }}
            >
              Tell {agent} what to change
            </MenuItem>
          ) : null}
        </OverflowMenu>
      </div>
      {card.summary ? <p className="mt-1 text-sm text-text-2">{revealHidden(card.summary)}</p> : null}
      {face ? <ScheduleFace card={card} face={face} /> : <DestinationRows card={card} />}

      <CardFieldList card={card} fields={headFields} editing={editing} draft={draft} setDraft={setDraft} />

      {!face && (card.body !== undefined || (editing && bodyEditable)) ? (
        <div className="mt-2 border-t border-line pt-2">
          {editing && bodyEditable ? (
            <Textarea
              aria-label="Message body"
              spellCheck={macSpellCheck()}
              rows={8}
              value={draft.body ?? body}
              onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
            />
          ) : (
            <CardBody text={body} markdown={card.body_format === 'markdown'} />
          )}
        </div>
      ) : null}

      <CardFieldList card={card} stacked fields={detailFields} editing={editing} draft={draft} setDraft={setDraft} />

      {card.attachments.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-2" aria-label="Attachments">
          {card.attachments.map((a) => (
            <li
              key={a.media_id}
              className="inline-flex max-w-full items-center gap-1.5 rounded-pill border border-line px-2.5 py-1 text-xs text-text-2"
            >
              <IconClip width={14} height={14} className="shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]" title={revealHidden(a.name)}>
                {revealHidden(a.name)}
              </span>
              <span className="shrink-0 font-mono">{sizeLabel(a.size)}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {card.kind === 'config' && themeOfCard(card.payload) ? <ThemePreview theme={themeOfCard(card.payload)} /> : null}
      {card.warning && (!face || face.alone) ? (
        <p className="mt-2 flex items-start gap-1.5 text-sm text-warn">
          <IconAlert width={16} height={16} className="mt-0.5 shrink-0" />
          {revealHidden(shownWarning(card.warning))}
        </p>
      ) : null}

      {card.payload !== undefined ? (
        <div className="mt-2">
          <button
            type="button"
            className="min-h-11 text-sm text-accent-text underline"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
          >
            Details
          </button>
          {detailsOpen && face ? <ScheduleRest card={card} /> : null}
          {detailsOpen ? (
            <pre
              data-testid="card-details"
              className="max-h-64 overflow-auto rounded-button bg-surface-2 p-2 font-mono text-xs text-text"
            >
              {revealHidden(JSON.stringify(card.payload, null, 2))}
            </pre>
          ) : null}
        </div>
      ) : null}

      {routed && ownThread && card.allow_revise && !editing && (
        <ReplyFromNotification id={card.id} hash={hash} field={noteRef} open={reviseOpen} />
      )}
      {reviseOpen ? (
        <div className="mt-2 space-y-2" data-reveal-whole="">
          <Textarea
            ref={noteRef}
            spellCheck={macSpellCheck()}
            aria-label={`What should ${agent} change?`}
            placeholder={`What should ${agent} change?`}
            value={note}
            readOnly={busy}
            onChange={(e) => {
              const words = e.target.value
              onAnswerDraft(() => ({ text: words }))
            }}
          />
          <div className="flex gap-2">
            <AnswerButton variant="outline" disabled={busy || note.trim() === ''} onClick={revise}>
              Send note
            </AnswerButton>
            <Button variant="ghost" onClick={() => setReviseOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2 break-words text-sm text-danger">
          {error}
        </p>
      ) : null}
      {pushWaiting ? (
        <p role="status" data-testid="push-approving" className="mt-2 text-sm text-text-2">
          Approving from the notification…
        </p>
      ) : null}
      {copied ? (
        <p role="status" className="mt-1 text-xs text-text-2">
          Copied
        </p>
      ) : null}

      {plainYes ? (
        <PhoneCardButtons
          card={card}
          busy={busy}
          editing={editing}
          edited={edits !== null}
          canEdit={hasEditable}
          alwaysKind={alwaysLabel && isAlwaysKind(card.kind) ? card.kind : null}
          onKill={kill}
          onToggleEdit={toggleEdit}
          onAllow={() => primary()}
          onAlways={() => primary({ always: true })}
        />
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <AnswerButton variant={isDeleteCard(card) ? 'outline' : 'danger'} disabled={busy} onClick={kill}>
            {killLabel}
          </AnswerButton>
          {hasEditable ? (
            <Button variant="outline" disabled={busy} aria-pressed={editing} onClick={toggleEdit}>
              {editing ? 'Cancel edit' : 'Edit'}
            </Button>
          ) : null}
          {alwaysLabel ? (
            <AnswerButton
              variant="outline"
              className="ml-auto"
              disabled={busy}
              onClick={() => primary({ always: true })}
              data-card-always=""
            >
              {alwaysLabel}
            </AnswerButton>
          ) : null}
          <AnswerButton
            {...primaryLook(card, !alwaysLabel)}
            disabled={busy}
            onClick={() => primary()}
            data-card-primary=""
          >
            {revealHidden(primaryText)}
          </AnswerButton>
        </div>
      )}
      <p className="mt-2 font-mono text-xs text-text-2" data-testid="card-expiry">
        {showCountdown
          ? `Expires in ${countdown(msLeft)}`
          : card.origin === 'background'
            ? `Expires ${formatExpiry(new Date(cardExpiryMs(card)).toISOString(), now)} if untouched`
            : null}
      </p>
    </article>
  )
}
