// The private card for a password or key (kind `secret`, #2464). It asks in plain words, holds one hidden field (SecretField) and
// shows what became of it: saved, not given, failed, or ended (it ran out, or Talos restarted). Everything on it except the plain name
// and the reason is Talos's own wording (SECRET_WORDING); "Where exactly?" shows the real name and the file, which the Mac fills in.
import { type CardT, SECRET_WORDING, SecretCardPayload, type SecretCardPayloadT } from '@talos-app/protocol'
import { useId, useRef, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { IconLock } from '../../ui/icons.tsx'
import { awaitingConfirmation, expiredReasonLine, isAltered, isExpiredNow } from './logic.ts'
import { SecretField } from './SecretField.tsx'
import { useFocusStatusOnResolve } from './useFocusStatusOnResolve.ts'
import { usePutBack } from './usePutBack.ts'
import { formatClock, revealHidden, useRelayNow } from './util.ts'

const say = (t: string, v: Record<string, string>) => t.replace(/\{(\w+)\}/g, (_m, k: string) => v[k] ?? '')

/** "December 22", on this device. Empty when the date cannot be read. */
export const dayWords = (iso: string): string => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })
}

type Ended = { tone: 'ok' | 'quiet' | 'bad'; text: string }

/** What a card that is no longer waiting says. Null while it waits. */
export function secretEnded(card: CardT, expired: boolean): Ended | null {
  if (card.state === 'done' && card.resolution?.action === 'kill')
    return { tone: 'quiet', text: SECRET_WORDING.declined }
  if (card.state === 'done')
    return { tone: 'ok', text: revealHidden(card.result?.text ?? say(SECRET_WORDING.saved, { name: card.title })) }
  if (card.state === 'failed') return { tone: 'bad', text: revealHidden(card.result?.text ?? "It wasn't saved.") }
  if (card.state === 'expired' || (card.state === 'pending' && expired))
    return { tone: 'quiet', text: revealHidden(card.result?.text ?? 'This card ran out. Ask for a new one.') }
  if (card.state === 'superseded') return { tone: 'quiet', text: 'This card was replaced.' }
  return null
}

export function SecretCard({ card, highlighted }: { card: CardT; highlighted?: boolean }) {
  const client = useTalosClient()
  const rootRef = useRef<HTMLElement>(null)
  const titleId = useId()
  const whereId = useId()
  const now = useRelayNow(card.state === 'pending' ? 30_000 : 60_000)
  const [where, setWhere] = useState(false)
  const [declining, setDeclining] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  usePutBack(card.id, () => {
    if (!declining) return
    setDeclining(false)
    setError("That didn't get through. Press it again.")
  })
  const parsed = SecretCardPayload.safeParse(card.payload)
  const payload: SecretCardPayloadT | null = parsed.success ? parsed.data : null
  const expired = isExpiredNow(card, now)
  const ended = secretEnded(card, expired)
  useFocusStatusOnResolve(rootRef, !!ended || awaitingConfirmation(card) || card.state === 'resolved' || sent)
  const header = (
    <div className="flex items-center gap-2 text-sm text-text-2">
      <IconLock width={18} height={18} />
      <span>Private</span>
    </div>
  )
  const shell = (children: React.ReactNode, tone = 'border-line') => (
    <article
      ref={rootRef}
      aria-labelledby={titleId}
      data-card-id={card.id}
      data-card-kind="secret"
      data-card-state={ended ? card.state : 'pending'}
      data-talos-protected=""
      data-payload-hash={card.payload_hash}
      className={cn('incised rounded-card border bg-surface p-4', tone, highlighted && 'ring-2 ring-accent')}
    >
      {header}
      <h3 id={titleId} className="mt-1 break-words text-lg font-medium text-text">
        {revealHidden(card.title)}
      </h3>
      {children}
    </article>
  )
  if (isAltered(card) || !payload)
    return shell(
      <p role="alert" className="mt-2 text-sm font-medium text-danger">
        This card could not be checked, so nothing can be entered on it.
      </p>,
      'border-danger',
    )
  if (ended) {
    const when = formatClock(card.result?.at ?? card.resolution?.at ?? '')
    return shell(
      <p
        data-testid="secret-ended"
        data-card-status=""
        tabIndex={-1}
        role="status"
        className={cn('mt-2 text-sm', ended.tone === 'bad' ? 'text-danger' : 'text-text-2')}
      >
        {ended.text}
        {when ? ` · ${when}` : ''}
        {card.state === 'expired' && expiredReasonLine(card, null) && !card.result?.text
          ? ` ${expiredReasonLine(card, null)}`
          : ''}
      </p>,
    )
  }
  // Only No thanks can be queued. Save goes directly to the Mac and always carries its resolution.
  if (awaitingConfirmation(card) || (card.state === 'resolved' && card.resolution?.action === 'kill'))
    return shell(
      <p
        data-testid="secret-ended"
        data-card-status=""
        tabIndex={-1}
        role="status"
        className="mt-2 text-sm text-text-2"
      >
        {SECRET_WORDING.declined}
      </p>,
    )
  if (card.state === 'resolved' || sent)
    return shell(
      <p data-card-status="" tabIndex={-1} role="status" className="mt-2 text-sm text-text-2">
        Saving…
      </p>,
    )
  const replaces = payload.replaces ? dayWords(payload.replaces) : ''
  const decline = async () => {
    const pending = client.store.getState().cards.find((c) => c.id === card.id && c.payload_hash === card.payload_hash)
    setDeclining(true)
    setError(null)
    try {
      await client.resolveCard(card.id, { action: 'kill', payloadHash: card.payload_hash })
      // Older relays acknowledge the tap without broadcasting the queued decision. Mirror it until
      // the Mac answers or the relay puts it back. Never overwrite an update that beat the ack.
      client.store.setState((s) => ({
        cards: s.cards.map((c) => (c === pending && c.state === 'pending' ? { ...c, state: 'resolved' } : c)),
      }))
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "That didn't go through.")
      setDeclining(false)
    }
  }
  return shell(
    <>
      <p className="mt-1 text-sm text-text-2">
        <span>{payload.agent} says: </span>
        <q data-testid="secret-reason" className="break-words">
          {revealHidden(card.summary ?? '')}
        </q>
      </p>
      <button
        type="button"
        aria-expanded={where}
        aria-controls={where ? whereId : undefined}
        data-testid="secret-where"
        className="-mt-1 block min-h-11 text-sm text-accent underline underline-offset-2"
        onClick={() => setWhere((w) => !w)}
      >
        {SECRET_WORDING.where}
      </button>
      {where ? (
        <dl id={whereId} data-testid="secret-where-text" className="m-0 mt-1 rounded-button bg-surface-2 p-2 text-sm">
          <dt className="text-text-2">Name</dt>
          <dd className="m-0 font-mono [overflow-wrap:anywhere]">{revealHidden(payload.name)}</dd>
          <dt className="mt-1 text-text-2">File</dt>
          <dd className="m-0 font-mono [overflow-wrap:anywhere]">{revealHidden(payload.path)}</dd>
        </dl>
      ) : null}
      {replaces ? (
        <p data-testid="secret-replaces" className="mt-1 text-sm text-text-2">
          {say(SECRET_WORDING.replaces, { date: replaces })}
        </p>
      ) : null}
      <SecretField
        target={{ cardId: card.id, name: payload.name, agent: payload.agent, pub: payload.pub }}
        secondLabel={card.kill_label}
        secondBusy={declining}
        notice={
          <div className="flex flex-col gap-1">
            <p className="m-0 text-xs text-text-2">{say(SECRET_WORDING.kept, { agent: payload.agent })}</p>
            <p className="m-0 text-xs text-text-2">{SECRET_WORDING.never}</p>
          </div>
        }
        onSecond={() => void decline()}
        onAnswer={(a) => setSent(a.state === 'saved')}
      />
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </>,
  )
}
