// The list in the chat: drawn under the agent's message when widget_save made one (`Message.widget`, protocol widgets.ts). It asks for no yes:
// the owner reads it and ticks it, and a tick is a mark on the list, never a message or an approval.
//
// The message holds the list as it was made; what the Mac says about it now takes its place. A thread's own session can mint the field,
// so a list the Mac keeps for another thread draws no card here.
import { applyWidgetTicks, type WidgetRefT, type WidgetT, type WidgetTickT } from '@talos-app/protocol'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useHostWords } from '../../lib/hostWords.ts'
import { cn } from '../../ui/cn.ts'
import { IconCheck } from '../../ui/icons.tsx'
import { HomeScreenButton } from './HomeScreenButton.tsx'
import { onWidgetState, putWidget, useWidgets } from './widgetsStore.ts'

export const WIDGET_CARD_TEXT = {
  deleted: 'This list was deleted.',
  notSaved: "That tick wasn't saved. Try again.",
  /** After "Your Mac is offline.": */
  offline: 'You can tick this list when it is back.',
} as const

export function WidgetCard({
  widgetRef,
  threadId,
  className,
}: {
  widgetRef: WidgetRefT
  /** The thread of the message that carries the list. */
  threadId: string
  className?: string | undefined
}) {
  const id = widgetRef.widget_id
  const client = useTalosClient()
  const online = useTalos((s) => s.presence.bridge_online)
  const readySeq = useTalos((s) => s.readySeq ?? 0)
  const now = useWidgets((s) => s.byId[id])
  const [failed, setFailed] = useState(false)
  // taps not yet answered: shown at once, over what the Mac last said
  const [pending, setPending] = useState<WidgetTickT[]>([])
  const queue = useRef<Promise<void>>(Promise.resolve())

  useEffect(() => client.onFrame('widget.state', onWidgetState), [client])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new connection may have missed a change, so it asks again
  useEffect(() => {
    if (online)
      client.widgets?.read(id).then(
        (w) => putWidget(id, w),
        () => {}, // the message's own copy stays
      )
  }, [client, id, online, readySeq])

  if (now === null)
    return (
      <p data-testid="widget-deleted" className={cn('m-0 text-sm text-text-2', className)}>
        {WIDGET_CARD_TEXT.deleted}
      </p>
    )
  if (now && now.thread_id !== threadId) return null

  const tick = (t: WidgetTickT) => {
    setFailed(false)
    setPending((p) => [...p, t])
    // one at a time, so an earlier answer never lands after a later one
    queue.current = queue.current.then(async () => {
      try {
        const w: WidgetT | null | undefined = await client.widgets?.tick(id, [t])
        if (w === undefined) throw new Error('no Mac to ask')
        putWidget(id, w)
      } catch {
        setFailed(true)
      }
      setPending((p) => p.filter((x) => x !== t))
    })
  }
  const { elements } = applyWidgetTicks((now ?? widgetRef).elements, pending)
  return (
    <List
      title={(now ?? widgetRef).title}
      elements={elements}
      canTick={online}
      failed={failed}
      onTick={tick}
      className={className}
    >
      <HomeScreenButton widgetId={id} />
    </List>
  )
}

function List({
  title,
  elements,
  canTick,
  failed,
  onTick,
  className,
  children,
}: Pick<WidgetRefT, 'title' | 'elements'> & {
  canTick: boolean
  failed: boolean
  onTick(t: WidgetTickT): void
  className?: string | undefined
  children?: ReactNode
}) {
  const words = useHostWords()
  return (
    <section
      aria-label={title}
      data-testid="widget-card"
      className={cn('flex flex-col gap-1 rounded-card border border-line bg-surface p-4', className)}
    >
      <h3 className="m-0 text-base font-semibold [overflow-wrap:anywhere]">{title}</h3>
      {elements.map((e, element) =>
        e.type === 'text' ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: an element has no name but its place
          <p key={element} className="m-0 text-sm text-text-2 [overflow-wrap:anywhere]">
            {e.text}
          </p>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: as above
          <ul key={element} className="m-0 flex list-none flex-col p-0">
            {e.items.map((it, item) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two items may have the same words
              <li key={item}>
                {/* biome-ignore lint/a11y/useSemanticElements: a round tick with the whole row as its target */}
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={it.done}
                  disabled={!canTick}
                  onClick={() => onTick({ element, item, text: it.text, done: !it.done })}
                  className="flex min-h-8 w-full items-start gap-3 py-1 text-left text-sm pointer-coarse:min-h-11 pointer-coarse:py-3"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-px grid size-[18px] shrink-0 place-items-center rounded-pill border-[1.5px] border-text-2 text-text-2',
                      !canTick && 'opacity-50',
                    )}
                  >
                    {it.done && <IconCheck width={12} height={12} strokeWidth={2.5} />}
                  </span>
                  <span className={cn('min-w-0 [overflow-wrap:anywhere]', it.done && 'text-text-2')}>{it.text}</span>
                </button>
              </li>
            ))}
          </ul>
        ),
      )}
      {!canTick && (
        <p data-testid="widget-offline" className="m-0 text-xs text-text-2">
          {words.offline} {WIDGET_CARD_TEXT.offline}
        </p>
      )}
      {failed && (
        <p role="alert" className="m-0 text-xs text-danger">
          {WIDGET_CARD_TEXT.notSaved}
        </p>
      )}
      {children}
    </section>
  )
}
