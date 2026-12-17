// CardView (spec 8.4): the approval card. It recomputes the hash from exactly what it renders, refuses to show buttons
// for an altered or expired card, supports inline edit (edited_hash), revise, "Always allow" for a send kind, and
// collapses to one line after a decision. The owner's signed tap is the whole approval (owner ruling 2026-11-14).
import {
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type AlwaysKind,
  alwaysKindOffered,
  alwaysToolHash,
  CARD_KIND_TABLE,
  CARD_KINDS,
  type CardIconKey,
  type CardKind,
  type CardT,
  cardExpiryMs,
  cardOffersAlways,
  type DialogTabAnswerT,
  type Host,
  isAgentCardKind,
  isAlwaysKind,
  isBodyEditable,
  permissionCardAllowsPrimary,
  ScheduleCardPayload,
  type SessionRuleT,
  SIGNIN_CODE_FIELD,
  sessionAllowWords,
  sessionRulesHash,
} from '@talos-app/protocol'
import { type ComponentType, type SVGProps, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useInRouterContext } from 'react-router'
import { announce } from '../../lib/announce.ts'
import { ANNOUNCE, SOURCE } from '../../lib/announceText.ts'
import { NoAnswerError, NotSentError, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { HttpError } from '../../lib/http.ts'
import { claimNativeApprove } from '../../lib/nativePush.ts'
import { cn } from '../../ui/cn.ts'
import {
  IconAlert,
  IconCardPay,
  IconChat,
  IconClip,
  IconClock,
  IconDiamond,
  IconKeyboard,
  IconMail,
  IconMegaphone,
  IconPush,
  IconRocket,
  IconScale,
  IconSettings,
  IconUndo,
} from '../../ui/icons.tsx'
import { Button, Input, Textarea } from '../../ui/index.ts'
import { StatusDot } from '../../ui/StatusDot.tsx'
import type { CardViewProps } from '../contracts.ts'
import { dateTimeLabel } from '../schedules/logic.ts'
import { answeredSaid, choiceSaid } from './announceAnswer.ts'
import { armToken, spendArm, takeArm, useArmedCard } from './arm.tsx'
import { CardMarkdown } from './CardMarkdown.tsx'
import { MenuItem, OverflowMenu } from './CardOverflowMenu.tsx'
import { DialogCard } from './DialogCard.tsx'
import {
  COUNTDOWN_WINDOW_MS,
  collapseLine,
  countdown,
  type EditDraft,
  editedHashFor,
  editsFromDraft,
  isAltered,
  isExpiredNow,
  KIND_LABEL,
  renderedHash,
} from './logic.ts'
import { alwaysToolShown, PermissionCardLive, sessionRulesShown } from './PermissionCard.tsx'
import { pushApproveFallbackLine, runPushApprove } from './pushApprove.ts'
import { ThemePreview, themeOfCard } from './ThemePreview.tsx'
import { talosToolWordsOf } from './talosToolWords.ts'
import { useClearUnsentOnReconnect } from './useClearUnsentOnReconnect.ts'
import { useFocusStatusOnResolve } from './useFocusStatusOnResolve.ts'
import { type PermissionReview, useDismissUnavailableReview, usePermissionReview } from './usePermissionReview.ts'
import { copyText, formatExpiry, prefersReducedMotion, revealHidden, useRelayNow } from './util.ts'

const BODY_PREVIEW_LINES = 6

type CardIcon = ComponentType<SVGProps<SVGSVGElement>>

/** One drawing per icon key the kind table names: a key missing here fails the type check. */
const ICON_BY_KEY = {
  mail: IconMail,
  chat: IconChat,
  rocket: IconRocket,
  'arrow-up': IconPush,
  megaphone: IconMegaphone,
  'card-pay': IconCardPay,
  scale: IconScale,
  diamond: IconDiamond,
  clock: IconClock,
  alert: IconAlert,
  settings: IconSettings,
  keyboard: IconKeyboard,
  undo: IconUndo,
} satisfies Record<CardIconKey, CardIcon>

/** One icon per card kind, read from the kind table (CARD_KIND_TABLE), so a kind cannot lack one. */
export const KIND_ICON = Object.fromEntries(CARD_KINDS.map((k) => [k, ICON_BY_KEY[CARD_KIND_TABLE[k].icon]])) as Record<
  CardKind,
  CardIcon
>

function KindIcon({ kind }: { kind: CardT['kind'] }) {
  // A kind this build does not know falls back rather than crashing. Strict parsing drops a newer peer's card; the
  // way one gets here is a cached snapshot (for example after rolling back to an older build). Own keys only, so a
  // kind named like an Object.prototype member ("constructor") is unknown too.
  const I: ComponentType<SVGProps<SVGSVGElement>> = Object.hasOwn(KIND_ICON, kind) ? KIND_ICON[kind] : IconDiamond
  return <I width={18} height={18} className="shrink-0 text-text" />
}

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
  undo: 'Always allow undos',
  config: 'Always allow settings changes',
}

/** The longest revision note the signed card.resolve frame takes. */
const REVISE_NOTE_MAX = 2000

/** Shown when a high-risk card was answered from a notification (error `open_in_app`). */
export const OPEN_IN_APP_COPY = 'This card is approved in the app, not from a notification.'
/** An older relay or Mac that still asks for the confirmation step this app no longer has (two old error codes). */
export const OLDER_STEP_COPY = 'Your Talos server or your Mac is older than this app. Update Talos, then try again.'

export function errorCopy(e: unknown, agent: string, host: Host | null): string {
  // The phone only says "nothing was sent" when the frame never left it, and never guesses at the outcome otherwise.
  if (e instanceof NotSentError) return `${e.message} Nothing was sent.`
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
  if (opts.session && sessionShown) return sessionAllowWords(sessionShown)
  return opts.always && alwaysLabel ? alwaysLabel : card.primary_label
}

export { CardViewWithReview as CardView }

function CardViewWithReview(props: CardViewProps) {
  const inRouter = useInRouterContext()
  return inRouter && props.card.kind === 'permission' ? <RoutedPermissionCard {...props} /> : <CardView {...props} />
}

function RoutedPermissionCard(props: CardViewProps) {
  const review = usePermissionReview(props.card.id)
  return <CardView {...props} permissionReview={review} />
}

function CardView({
  card,
  threadName,
  highlighted,
  armPrimary,
  inline = true,
  permissionReview,
}: CardViewProps & { permissionReview?: PermissionReview }) {
  const host = useHost()
  const client = useTalosClient()
  const agent = useTalos((s) => s.config?.agent.name ?? 'Talos')
  const timeZone = useTalos((s) => s.config?.timezone ?? 'UTC')
  // The relay's clock: `expires_at` is its time, and a phone clock minutes off must not expire a live card (or keep a dead one).
  const now = useRelayNow(card.state === 'pending' ? 1000 : 30_000)
  const rootRef = useRef<HTMLElement>(null)
  const titleId = useId()

  const altered = useMemo(() => isAltered(card), [card])
  const hash = useMemo(() => renderedHash(card), [card])
  const expired = isExpiredNow(card, now)
  const line = collapseLine(card, { agent, timeZone, nowMs: now, host })
  const live = card.state === 'pending' && !altered && !expired
  useFocusStatusOnResolve(rootRef, Boolean(line) && !altered)

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<EditDraft>({ fields: {}, body: undefined })
  const [reviseOpen, setReviseOpen] = useState(false)
  const [note, setNote] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  // Set once the Mac has been sent a decision; the card stays buttonless until `card.state` leaves 'pending'.
  const [decided, setDecided] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useDismissUnavailableReview(
    permissionReview,
    permissionReview !== undefined && live && !decided && permissionCardAllowsPrimary(card),
  )
  useClearUnsentOnReconnect(error, () => setError(null))
  const [copied, setCopied] = useState(false)
  const [pulse, setPulse] = useState(false)
  // Approved straight from a high-risk card's notification Approve (pushApprove.ts): once the Mac says yes, the card also says
  // "Approved" and its title. Until then it reads "Sending…" like any other tap (the relay taking the frame is not the yes).
  // No card approval has an Undo today, so none is offered here.
  const [pushApproved, setPushApproved] = useState(false)
  // Asks for focus on the primary button once it is enabled again (after a notification Approve that only arms the card).
  const [focusAsk, setFocusAsk] = useState(0)
  // A notification Approve is waiting for the page to be able to sign (a tap that launched the app).
  const [pushWaiting, setPushWaiting] = useState(false)
  // Ask again on an expired card (owner call O2): one ordinary message to the card's thread, no new frame.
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

  // `said` is what the screen-reader announcer says once the answer went (a failure shows in the card's own alert instead).
  const run = async (said: string, fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      if ((await fn()) !== false) announce(said, SOURCE.card(card.id))
    } catch (e) {
      setError(errorCopy(e, agent, host))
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
  const primary = (opts: { always?: true; session?: true; tool?: true } = {}) =>
    run(
      answeredSaid(revealHidden(pressedWords(card, opts, alwaysLabel, sessionShown, tool?.words ?? null))),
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
        setDecided(true)
      },
    )
  latest.current = { live: live && !decided, busy }
  // A notification Approve with the shell's token. The card is read again from the store at each step (pushApprove.ts), and
  // what is signed is the hash of that copy: the plain primary, no edit, no "Always allow", no session rule.
  const approveFromPush = async (nonce: string) => {
    const store = client.store
    // the buttons wait while the run does (it may wait for the page to be able to sign), so a tap cannot race it
    setBusy(true)
    setPushWaiting(true)
    setError(null)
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
      setDecided(true)
      setPushApproved(true)
      announce(answeredSaid(revealHidden(card.primary_label)), SOURCE.card(card.id))
      return
    }
    // never left the phone (not ready in time, the shell could not be asked, offline, not confirmed, the key could not be
    // read or used): armed for a manual tap, with a line saying so
    const unsent =
      o.kind === 'fallback' ||
      (o.kind === 'failed' && (o.error instanceof NotSentError || !(o.error instanceof TalosClientError)))
    if (o.kind === 'failed' && !unsent) return setError(errorCopy(o.error, agent, host))
    if (unsent) setError(pushApproveFallbackLine(revealHidden(card.primary_label)))
    setFocusAsk((n) => n + 1)
  }
  const pushApproveRef = useRef(approveFromPush)
  pushApproveRef.current = approveFromPush
  const kill = () =>
    run(answeredSaid(revealHidden(card.kill_label)), async () => {
      await client.resolveCard(card.id, { action: 'kill', payloadHash: hash })
      setDecided(true)
    })
  // "Deny with a note" on a permission card: the same kill, with the owner's words signed in `note` (none: a plain kill)
  const killWithNote = (note: string | undefined) =>
    run(answeredSaid(revealHidden(card.kill_label)), async () => {
      await client.resolveCard(card.id, { action: 'kill', payloadHash: hash, ...(note ? { note } : {}) })
      setDecided(true)
    })
  // a button of a needs-you dialog card; the login card's one button carries no index
  const choose = (choice: number | null, text?: string) =>
    run(choiceSaid(card, choice), async () => {
      await client.resolveCard(card.id, {
        action: 'primary',
        payloadHash: hash,
        ...(choice === null ? {} : { choice }),
        // a question's free-text option: the owner's words, signed with the rest of the frame
        ...(text === undefined ? {} : { text }),
      })
      setDecided(true)
    })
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
      setDecided(true)
    })
  // a card of several questions: every choice in one signed resolve
  const answerAll = (answers: DialogTabAnswerT[]) =>
    run(answeredSaid('your answers'), async () => {
      await client.resolveCard(card.id, { action: 'primary', payloadHash: hash, answers })
      setDecided(true)
    })
  const revise = () => {
    if (note.trim().length > REVISE_NOTE_MAX) {
      setError(`That note is too long. Keep it to ${REVISE_NOTE_MAX.toLocaleString('en-US')} characters or fewer.`)
      return
    }
    return run(ANNOUNCE.revisionSent, async () => {
      await client.resolveCard(card.id, { action: 'revise', payloadHash: hash, note: note.trim() })
      setReviseOpen(false)
      setNote('')
      setDecided(true)
    })
  }

  const kindInfo = Object.hasOwn(KIND_LABEL, card.kind) ? KIND_LABEL[card.kind] : KIND_LABEL.generic
  const header = (
    <div className="flex items-center gap-2 text-sm text-text-2">
      <KindIcon kind={card.kind} />
      <span className="text-xs font-semibold uppercase tracking-[var(--tracking-caps)]">
        {kindInfo.label} · {threadName}
      </span>
      <span className="ml-auto flex items-center gap-1">
        {live && card.kind !== 'dialog' ? (
          // A solid accent pill rather than a warn-coloured Badge, so the card that needs you stands out from a status badge.
          <span className="inline-flex items-center gap-1.5 rounded-pill bg-accent px-2 py-0.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-on-accent">
            <StatusDot shape="solid" size={8} />
            Needs you
          </span>
        ) : null}
      </span>
    </div>
  )

  // A card that ran out of time unseen (past `expires_at`, or the relay already marked it expired).
  // Ask again only on a card the agent itself minted: it can re-issue that one. A card the bridge made has no agent behind it.
  const lapsed =
    isAgentCardKind(card.kind) && (expired || card.state === 'expired' || card.resolution?.action === 'expired')
  const askAgain = async () => {
    if (ask.kind === 'sending') return
    setAsk({ kind: 'sending' })
    try {
      // A fixed sentence and the card's id, never its title: the title is agent-written (it can derive from outside
      // content) and this message goes out signed as the owner's own words.
      const r = await client.sendMessage({
        threadId: card.thread_id,
        text: `Please ask me again about card ${card.id}. It expired before I saw it.`,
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
  const shared = { card, header, titleId, rootRef, pulse, hash, now, busy, error, timeZone }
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
          <span data-testid="collapse-line" className="text-sm text-text" aria-live="polite">
            {revealHidden(line)}
          </span>
          <span id={titleId} className="min-w-0 flex-1 truncate text-sm text-text-2">
            {revealHidden(talosToolWordsOf(card)?.title ?? card.title)}
          </span>
        </button>
        {pushApproved && macApproved(card) ? <PushApprovedLine title={card.title} /> : null}
        {expanded ? (
          <div className="mt-2 space-y-2 border-t border-line pt-2 text-sm text-text-2">
            {header}
            {card.result ? <p>{revealHidden(card.result.text)}</p> : null}
            {card.resolution?.note ? (
              <p className="[overflow-wrap:anywhere]">Note: {revealHidden(card.resolution.note)}</p>
            ) : null}
            <DestinationRows card={card} />
          </div>
        ) : null}
        {lapsed ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {ask.kind === 'sent' || ask.kind === 'queued' ? (
              <p role="status" data-testid="ask-again-status" className="text-sm text-text-2">
                {ask.kind === 'queued'
                  ? placeWords(`Queued. ${agent} will ask again when your Mac is back.`, host)
                  : `Asked. ${agent} will send it again.`}
              </p>
            ) : (
              <Button variant="outline" data-testid="ask-again" disabled={ask.kind === 'sending'} onClick={askAgain}>
                {ask.kind === 'sending' ? 'Asking…' : 'Ask again'}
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
  if (decided && live) {
    return (
      <article
        ref={rootRef}
        aria-labelledby={titleId}
        data-card-id={card.id}
        data-card-state="sending"
        className="incised rounded-card bg-surface p-3"
      >
        <p data-testid="collapse-line" role="status" aria-live="polite" className="text-sm text-text">
          Sending… waiting for {agent} to confirm.
        </p>
        <span id={titleId} className="block truncate text-sm text-text-2">
          {revealHidden(card.title)}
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
        review={permissionReview}
        highlighted={highlighted}
        onAllow={() => primary()}
        onAllowSession={() => primary({ session: true })}
        onAlwaysAllow={() => primary({ tool: true })}
        alwaysWords={tool?.words}
        alwaysWarning={tool?.warning}
        onDeny={kill}
        onDenyWithNote={killWithNote}
      />
    )

  // ---- live pending card ----------------------------------------------------------------------------------------
  const body = card.body ?? ''
  const bodyLines = body.split('\n')
  const longBody = bodyLines.length > BODY_PREVIEW_LINES || body.length > 600
  const msLeft = cardExpiryMs(card) - now
  const showCountdown = msLeft <= COUNTDOWN_WINDOW_MS
  const primaryText = edits ? `${card.primary_label} edited` : card.primary_label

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
          <MenuItem
            onClick={() => {
              setDetailsOpen(true)
              setMenuOpen(false)
            }}
          >
            View details
          </MenuItem>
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
                setReviseOpen(true)
                setMenuOpen(false)
              }}
            >
              Tell {agent} what to change
            </MenuItem>
          ) : null}
        </OverflowMenu>
      </div>
      {card.summary ? <p className="mt-1 text-sm text-text-2">{revealHidden(card.summary)}</p> : null}
      <DestinationRows card={card} />

      {card.fields.length > 0 ? (
        <dl className="mt-2 space-y-1 text-sm">
          {card.fields.map((f, i) => (
            // by position: an older card may repeat a key, and two rows sharing a React key can swap what they show
            // biome-ignore lint/suspicious/noArrayIndexKey: the field list of a card never reorders
            <div key={`${i}:${f.key}`} className="flex flex-col gap-1 sm:flex-row sm:gap-3">
              <dt className="w-24 shrink-0 pt-0.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
                {f.label}
              </dt>
              <dd className="min-w-0 flex-1 whitespace-pre-wrap break-words text-text">
                {editing && f.editable ? (
                  f.multiline ? (
                    <Textarea
                      aria-label={f.label}
                      value={draft.fields[f.key] ?? f.value}
                      onChange={(e) => setDraft((d) => ({ ...d, fields: { ...d.fields, [f.key]: e.target.value } }))}
                    />
                  ) : (
                    <Input
                      aria-label={f.label}
                      value={draft.fields[f.key] ?? f.value}
                      onChange={(e) => setDraft((d) => ({ ...d, fields: { ...d.fields, [f.key]: e.target.value } }))}
                    />
                  )
                ) : (
                  <bdi>{revealHidden(f.value)}</bdi>
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {card.body !== undefined || (editing && bodyEditable) ? (
        <div className="mt-2 border-t border-line pt-2">
          {editing && bodyEditable ? (
            <Textarea
              aria-label="Message body"
              rows={8}
              value={draft.body ?? body}
              onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
            />
          ) : (
            <>
              {card.body_format === 'markdown' ? (
                // the app's own sanitising renderer (no raw HTML, links leave only through the platform); hidden characters
                // are turned into visible tokens first, like every other line of a card
                <div
                  data-testid="card-body"
                  className={cn('break-words text-md text-text', !showAll && longBody && 'max-h-36 overflow-hidden')}
                >
                  <CardMarkdown text={body} />
                </div>
              ) : (
                <p
                  data-testid="card-body"
                  className={cn(
                    'whitespace-pre-wrap break-words text-md text-text',
                    !showAll && longBody && 'line-clamp-6',
                  )}
                >
                  {revealHidden(body)}
                </p>
              )}
              {longBody ? (
                <button
                  type="button"
                  className="mt-1 min-h-11 text-sm text-accent-text underline"
                  onClick={() => setShowAll((v) => !v)}
                >
                  {showAll ? 'Show less' : 'Show all'}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}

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
      {card.warning ? (
        <p className="mt-2 flex items-start gap-1.5 text-sm text-warn">
          <IconAlert width={16} height={16} className="mt-0.5 shrink-0" />
          {revealHidden(card.warning)}
        </p>
      ) : null}

      {detailsOpen || card.payload !== undefined ? (
        <div className="mt-2">
          <button
            type="button"
            className="min-h-11 text-sm text-accent-text underline"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
          >
            Details
          </button>
          {detailsOpen ? (
            <pre
              data-testid="card-details"
              className="max-h-64 overflow-auto rounded-button bg-surface-2 p-2 font-mono text-xs text-text"
            >
              {revealHidden(JSON.stringify(card.payload ?? null, null, 2))}
            </pre>
          ) : null}
        </div>
      ) : null}

      {reviseOpen ? (
        <div className="mt-2 space-y-2">
          <Textarea
            aria-label={`What should ${agent} change?`}
            placeholder={`What should ${agent} change?`}
            value={note}
            readOnly={busy}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy || note.trim() === ''} onClick={revise}>
              Send note
            </Button>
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

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="danger" disabled={busy} onClick={kill}>
          {revealHidden(card.kill_label)}
        </Button>
        {hasEditable ? (
          <Button
            variant="outline"
            disabled={busy}
            aria-pressed={editing}
            onClick={() => {
              if (editing) {
                setEditing(false)
                setDraft({ fields: {}, body: undefined })
              } else setEditing(true)
            }}
          >
            {editing ? 'Cancel edit' : 'Edit'}
          </Button>
        ) : null}
        {alwaysLabel ? (
          <Button
            variant="outline"
            className="ml-auto"
            disabled={busy}
            onClick={() => primary({ always: true })}
            data-card-always=""
          >
            {alwaysLabel}
          </Button>
        ) : null}
        <Button
          className={alwaysLabel ? undefined : 'ml-auto'}
          disabled={busy}
          onClick={() => primary()}
          data-card-primary=""
        >
          {revealHidden(primaryText)}
        </Button>
      </div>
      <p className="mt-2 font-mono text-xs text-text-2" data-testid="card-expiry">
        {showCountdown
          ? `Expires in ${countdown(msLeft)}`
          : card.origin === 'background'
            ? `Expires ${formatExpiry(new Date(cardExpiryMs(card)).toISOString(), timeZone, now)} if untouched`
            : null}
      </p>
    </article>
  )
}

/** The Mac's own answer says the card was approved (only its card.update carries a resolution), and nothing since failed. */
function macApproved(card: CardT): boolean {
  if (card.state !== 'resolved' && card.state !== 'done') return false
  return card.resolution?.action === 'primary' && card.result?.ok !== false
}

/** The one line after a notification Approve went: "Approved" and the card's title. No Undo: no card approval has one today. */
function PushApprovedLine({ title }: { title: string }) {
  return (
    <p data-testid="push-approved" role="status" aria-live="polite" className="truncate text-sm font-medium text-text">
      Approved · {revealHidden(title)}
    </p>
  )
}

/** Display only (the bound text is untouched): a schedule card's ISO "Next" in plain words, and "As" that follows the runner. */
function destinationText(card: CardT, d: { label: string; value: string }): string {
  if (card.kind !== 'schedule') return d.value
  if (d.label === 'Next' && /^\d{4}-\d\d-\d\dT/.test(d.value)) {
    const tz = ScheduleCardPayload.safeParse(card.payload).data?.preview.tz
    if (tz && !Number.isNaN(Date.parse(d.value)))
      return dateTimeLabel(d.value, tz, Intl.DateTimeFormat().resolvedOptions().timeZone)
  }
  if (
    d.label === 'As' &&
    d.value.startsWith('Full permissions') &&
    card.destination.some((x) => x.label === 'Where' && /live session/.test(x.value))
  )
    return 'As your live agent (its permissions)'
  return d.value
}

function DestinationRows({ card }: { card: CardT }) {
  if (card.destination.length === 0) return null
  // "To" fits 3rem; a schedule card's "Proposed by" and "Posts to" need more room (the label overran its value)
  const wide = card.destination.some((d) => d.label.length > 5)
  return (
    <dl className="mt-2 space-y-1 text-sm">
      {card.destination.map((d) => (
        <div key={`${d.label}:${d.value}`} className="flex gap-3">
          <dt
            className={cn(
              wide ? 'w-24' : 'w-12',
              'shrink-0 pt-0.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2',
            )}
          >
            {d.label}
          </dt>
          <dd className="min-w-0 break-words text-text">
            <bdi>{revealHidden(destinationText(card, d))}</bdi>
          </dd>
        </div>
      ))}
    </dl>
  )
}
