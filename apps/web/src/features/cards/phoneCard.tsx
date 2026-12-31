// The phone's drawing of a card that can be approved: two rows of equal buttons and the words around them. Only drawing and words:
// every button calls the same handler the computer's button calls, so what is signed does not change. A permission card uses the
// rows at every width.
import { type AlwaysKind, type CardKind, type CardT, isPageShareCard } from '@talos-app/protocol'
import { type ReactNode, useId } from 'react'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { cn } from '../../ui/cn.ts'
import { Button } from '../../ui/index.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { isDeleteCard, shownKillLabel } from './logic.ts'
import { revealHidden } from './util.ts'

export const usePhoneCard = (): boolean => useMediaQuery(PHONE_QUERY)

/**
 * The card kinds whose button is a plain yes. A decision asks a question and a settings card says what it does in its buttons, so
 * both keep their own; so does a kind this build does not know. Permission and dialog cards have layouts of their own.
 */
const PLAIN_YES: ReadonlySet<string> = new Set<CardKind>([
  'email',
  'message',
  'deploy',
  'push',
  'publish',
  'purchase',
  'generic',
  'schedule',
  'undo',
  'app_action',
])
export const isPlainYes = (kind: string): boolean => PLAIN_YES.has(kind)
/** A schedule's and a share card's buttons say what they do on a phone too ("Create job", "Don't share"), in the computer's colors. */
export const namesItsButtons = (card: CardT): boolean => card.kind === 'schedule' || isPageShareCard(card)

/** What the kind's Always allow covers, said under the buttons. Keyed like ALWAYS_ALLOW_LABEL, so a kind cannot lack one. */
export const ALWAYS_COVERS: Record<AlwaysKind, string> = {
  email: 'every email',
  message: 'every message',
  // a standing grant for deploys also covers a push (protocol alwaysAllowed)
  deploy: 'publishing software and sending code',
  publish: 'all publishing',
  purchase: 'every purchase',
  push: 'every code push',
  generic: 'every general approval',
  schedule: 'routine schedule changes. New jobs and new instructions still need your approval',
  config: 'routine settings changes',
}

/** A button in a permission card's Details: every row as wide as the others, its words at the left. */
export const PHONE_CHOICE = 'h-auto min-h-11 w-full justify-start whitespace-normal border border-line py-2 text-left'

// What may stand beside the label in a title that says it: the edge, a space with no number across it, or punctuation that
// itself ends there. Anything else (a hyphen, a dot inside a host name, a slash, more digits) makes it a longer target.
const SAID_BEFORE = '(?<=^|(?<![\\p{N}\\s])\\s+|(?:^|\\s)[("\'\u201c\u2018\\[])'
const SAID_AFTER = '(?=$|\\s+(?![\\s\\p{N}])|[.,;:!?)"\'\u201d\u2019\\]]+(?:$|\\s+(?![\\s\\p{N}])))'

/**
 * Whether the title already says the whole of the old button's label, as words of its own ("Pay €61" is not in "Pay €612").
 * When it does not, the card shows the label above the buttons: an amount or a target may be only there.
 */
export function titleSays(title: string, label: string): boolean {
  const words = label.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${SAID_BEFORE}${words}${SAID_AFTER}`, 'iu').test(title)
}

/** The spoken name of a short button, keeping the target: "Allow: Pay €612.00". Undefined when the button already says it. */
export const spokenName = (shown: string, label: string): string | undefined =>
  shown === label ? undefined : `${shown}: ${label}`

export const PHONE_BUTTON = 'h-auto w-full min-w-0 whitespace-normal py-2 [overflow-wrap:anywhere]'
export const PHONE_BUTTON_OUTLINE = `${PHONE_BUTTON} border border-line`
export const PHONE_BUTTON_ALWAYS = `${PHONE_BUTTON} bg-text text-bg hover:bg-text hover:brightness-95`

/**
 * One row: two halves, or the one button over the full width. At large text the two go one below the other, in this order (the
 * one to allow is written last).
 */
export function ButtonRow({ children }: { children: ReactNode }) {
  return (
    <div data-card-row="" className="grid grid-cols-[repeat(auto-fit,minmax(min(7rem,100%),1fr))] gap-2">
      {children}
    </div>
  )
}

/** The buttons of a plain-yes card on a phone, with the label line above them and the covering line below. */
export function PhoneCardButtons({
  card,
  busy,
  editing,
  edited,
  canEdit,
  alwaysKind,
  onKill,
  onToggleEdit,
  onAllow,
  onAlways,
}: {
  card: CardT
  busy: boolean
  editing: boolean
  /** An edit that changes something: the button and its spoken name say "edited". */
  edited: boolean
  canEdit: boolean
  /** The kind, only when "Always allow" is offered on this card (decided by the caller, as on a computer). */
  alwaysKind: AlwaysKind | null
  onKill: () => void
  onToggleEdit: () => void
  onAllow: () => void
  onAlways: () => void
}) {
  const coversId = useId()
  const label = revealHidden(card.primary_label)
  const own = namesItsButtons(card)
  const removes = isDeleteCard(card)
  const allowText = own ? label : edited ? 'Allow edited' : 'Allow'
  const kill = revealHidden(shownKillLabel(card.kill_label))
  const killText = own ? kill : 'Deny'
  // after an edit the drafted label may name what is no longer true, so it stays and says so
  const named = edited ? `${label} (before your edit)` : label
  const plain =
    own ||
    label === 'Allow' ||
    (label === 'Send' && (card.kind === 'email' || card.kind === 'message')) ||
    titleSays(revealHidden(card.title), label)
  return (
    <div className="mt-3 space-y-2">
      {plain && !edited ? null : (
        <p data-testid="card-action-label" className="break-words text-sm font-semibold text-text">
          {named}
        </p>
      )}
      <ButtonRow>
        <AnswerButton
          variant={removes ? 'outline' : 'danger'}
          className={PHONE_BUTTON_OUTLINE}
          aria-label={spokenName(killText, kill)}
          disabled={busy}
          onClick={onKill}
        >
          {killText}
        </AnswerButton>
        {canEdit ? (
          <Button
            variant="outline"
            className={PHONE_BUTTON}
            disabled={busy}
            aria-pressed={editing}
            onClick={onToggleEdit}
          >
            {editing ? 'Cancel edit' : 'Edit'}
          </Button>
        ) : null}
      </ButtonRow>
      <ButtonRow>
        {alwaysKind ? (
          <AnswerButton
            className={PHONE_BUTTON_ALWAYS}
            aria-describedby={coversId}
            disabled={busy}
            onClick={onAlways}
            data-card-always=""
          >
            Always Allow
          </AnswerButton>
        ) : null}
        <AnswerButton
          variant={removes ? 'danger' : 'primary'}
          className={cn(PHONE_BUTTON, removes && 'border border-danger')}
          aria-label={spokenName(allowText, named)}
          disabled={busy}
          onClick={onAllow}
          data-card-primary=""
        >
          {allowText}
        </AnswerButton>
      </ButtonRow>
      {alwaysKind ? (
        <p id={coversId} data-testid="card-always-covers" className="text-sm text-text-2">
          Always Allow covers {ALWAYS_COVERS[alwaysKind]}.
        </p>
      ) : null}
    </div>
  )
}
