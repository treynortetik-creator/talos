import { type ComponentType, lazy, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isChunkError, PartNotLoaded } from './chunkError.ts'
import { isImeKey } from './keys.ts'
import { PotteryFrieze } from './Meander.tsx'

/* `late` (app.css): seen only after a moment, so a part that is nearly here shows no flash. The words take the colour of what they
   stand in: the sidebar and the phone's menu are black in both themes. */
export const loadingPanel = (
  <div role="status" className="late p-4">
    Loading…
  </div>
)
export const loadingLine = <p className="late text-text-2">Loading…</p>

/** Keeps the place of a whole screen. */
export const ScreenPlace = ({ late = '' }: { late?: string }) => (
  <div role="status" className={`${late} flex flex-col items-center gap-3 p-6 text-text-2`}>
    <PotteryFrieze />
    Loading…
  </div>
)

/** What stands in for a part that is not there yet. With `retry`, it could not be loaded; `reload`: trying again did not help. */
type StandInProps = { close?: (() => void) | undefined; retry?: (() => void) | undefined; reload?: boolean }

const action = 'min-h-11 min-w-11 px-2 font-semibold underline'

function Actions({ close, retry, reload }: StandInProps) {
  return (
    <>
      {retry && (
        <button type="button" className={action} onClick={retry}>
          Try again
        </button>
      )}
      {reload && (
        <button type="button" className={action} onClick={() => location.reload()}>
          Reload
        </button>
      )}
      {close && (
        <button type="button" className={action} onClick={close}>
          Close
        </button>
      )}
    </>
  )
}

function InPlace({ close, retry, reload = false }: StandInProps) {
  if (!retry) return loadingPanel
  return (
    <div className="flex flex-wrap items-center gap-x-2 p-4">
      <span role="status">Couldn't load this.</span>
      <div className="-ml-2 flex flex-wrap">
        <Actions close={close} retry={retry} reload={reload} />
      </div>
    </div>
  )
}

/** The same dim as a sheet's own backdrop, so the sheet appears on it without a flash. Escape is for it alone: nothing behind it closes. */
export function PartCover({
  close,
  retry,
  reload = false,
  className = 'fixed inset-0 z-50 bg-black/50 text-white *:bg-black/60', // a light page alone leaves white words too pale
}: StandInProps & { className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  const onClose = useRef(close)
  onClose.current = close
  useLayoutEffect(() => {
    const before = document.activeElement
    box.current?.querySelector('button')?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeKey(e)) return
      e.preventDefault()
      e.stopImmediatePropagation()
      if (!e.repeat) onClose.current?.()
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      // before the part itself opens: it gives the focus back to where it was
      if (before instanceof HTMLElement) before.focus({ preventScroll: true })
    }
  }, [])
  return (
    <div
      ref={box}
      role="dialog"
      aria-modal="true"
      aria-label={retry ? "Couldn't load this" : 'Loading'}
      data-state="open"
      className={`pointer-events-auto grid place-content-center justify-items-center ${retry ? '' : 'late'} ${className}`}
    >
      <div className="grid justify-items-center rounded-card px-4 py-2">
        <span role="status">{retry ? "Couldn't load this." : 'Loading…'}</span>
        <div className="flex">
          <Actions close={close} retry={retry} reload={reload} />
        </div>
      </div>
    </div>
  )
}

export const SearchCover = (p: StandInProps) => <PartCover {...p} className="absolute inset-0 z-10 bg-bg text-text-2" />

/** For a page of its own, outside the shell. */
export const PageCover = (p: StandInProps) => <PartCover {...p} className="fixed inset-0 z-50 bg-bg text-text" />

/** Keeps the place of a card in a chat while its code loads. */
export const cardPlace = (
  <div className="late">
    <div className="h-24 animate-pulse rounded-card bg-surface-2" />
  </div>
)
export const appPlace = (
  <div className="late" data-testid="app-suspense">
    <div className="h-40 animate-pulse rounded-card bg-surface-2" />
  </div>
)

const failed = new Set<() => void>()
/** The connection is back: parts on screen that could not be loaded are asked for again. */
export function loadFailedParts(): void {
  for (const retry of [...failed]) retry()
}

type Miss = { error: unknown; again: boolean }

function Failed({
  StandIn,
  close,
  retry,
  miss,
}: {
  StandIn: ComponentType<StandInProps>
  close: (() => void) | undefined
  retry: () => void
  miss: Miss
}) {
  useEffect(() => {
    failed.add(retry)
    return () => void failed.delete(retry)
  })
  const reload = miss.again || (miss.error instanceof Error && isChunkError(miss.error))
  return <StandIn close={close} retry={retry} reload={reload} />
}

/** The part's own way to close, whatever it calls it. */
function closeOf(part: object): (() => void) | undefined {
  const { onClose, onCancel, onOpenChange } = part as {
    onClose?: () => void
    onCancel?: () => void
    onOpenChange?: (open: boolean) => void
  }
  return onClose ?? onCancel ?? (onOpenChange && (() => onOpenChange(false)))
}

const Nothing = () => null

/** The code of a late part, asked for once and kept. A failed try is forgotten, so the next one asks again. */
function codeOf<P extends object>(load: () => Promise<ComponentType<P>>) {
  let coming: Promise<void> | undefined
  const code = {
    Part: undefined as ComponentType<P> | undefined,
    /** Why the last try failed, until the next one starts. */
    error: undefined as unknown,
    load: () => {
      if (!coming) code.error = undefined
      coming ??= load().then(
        (Part) => {
          code.Part = Part
        },
        (error) => {
          coming = undefined
          code.error = error
          throw error
        },
      )
      return coming
    },
  }
  return code
}

type Code<P extends object> = ReturnType<typeof codeOf<P>>

/** Draws what is here now. React's own `lazy` waits a step even for code that is here, and keeps a stand-in it has drawn for 300 ms. */
function useCode<P extends object>(code: Code<P>, before?: unknown) {
  const [failed, setFailed] = useState<Miss | undefined>(() => (before ? { error: before, again: false } : undefined))
  const misses = useRef(before ? 1 : 0)
  const [, arrived] = useState(false)
  const ask = () => {
    setFailed(undefined)
    code.load().then(
      () => arrived(true),
      (error) => setFailed({ error, again: misses.current++ > 0 }),
    )
  }
  // What this render saw: the code can land before the commit, and then only asking draws it.
  const { Part } = code
  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening asks once, "Try again" asks for the rest
  useLayoutEffect(() => {
    if (!Part && !failed) ask()
  }, [])
  return { Part, failed, ask }
}

// A panel or a row can load without replacing the chat around it with the route's fallback, and can fail without taking it down.
export function lazyPanel<P extends object>(
  load: () => Promise<ComponentType<P>>,
  StandIn: ComponentType<StandInProps> = InPlace,
) {
  const code = codeOf(load)
  return Object.assign(
    (props: P & { onClose?: (() => void) | undefined }) => {
      const { Part, failed, ask } = useCode(code)
      if (Part) return <Part {...props} />
      const Stand = (props as { open?: boolean }).open === false ? Nothing : StandIn
      const close = closeOf(props)
      return failed ? <Failed StandIn={Stand} close={close} retry={ask} miss={failed} /> : <Stand close={close} />
    },
    { load: code.load },
  )
}

/** A new version, or a fault in the code itself, is for the error screen around it. */
function throwUnlessNotLoaded({ error }: Miss) {
  if (!(error instanceof PartNotLoaded)) throw error
}

/** A page or a row. */
export function lazyPage<P extends object>(
  load: () => Promise<ComponentType<P>>,
  fallback: ReactNode | ((props: P) => ReactNode) = loadingLine,
  StandIn: ComponentType<StandInProps> = InPlace,
) {
  const code = codeOf(load)
  return Object.assign(
    (props: P) => {
      const { Part, failed, ask } = useCode(code)
      if (Part) return <Part {...props} />
      if (failed) {
        throwUnlessNotLoaded(failed)
        return <Failed StandIn={StandIn} close={closeOf(props)} retry={ask} miss={failed} />
      }
      return typeof fallback === 'function' ? fallback(props) : fallback
    },
    { load: code.load },
  )
}

const HOLD_MS = 150
let drawn = false
/** The start is over: from now on there is a screen to leave. */
export function firstScreenDrawn(): void {
  drawn = true
}

/** Back to the screen that was left, if there is one (the router counts its entries). */
const goBack = () => (history.state?.idx > 0 ? () => history.back() : undefined)

/** A screen whose code is slow, or did not come. */
function Waiting<P extends object>({ code, part, onShown }: { code: Code<P>; part: P; onShown: () => void }) {
  const { Part, failed, ask } = useCode(code, code.error)
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when it is on screen
  useEffect(onShown, [])
  if (Part) return <Part {...part} />
  if (!failed) return <ScreenPlace />
  throwUnlessNotLoaded(failed)
  return (
    <div className="safe-top">
      <Failed StandIn={InPlace} close={goBack()} retry={ask} miss={failed} />
    </div>
  )
}

/** A screen of the shell: the one being left stays until this one's code is here, but not for longer than a moment. */
export function lazyScreen<P extends object>(load: () => Promise<ComponentType<P>>) {
  const code = codeOf(load)
  let later: ComponentType<P> | undefined
  const onShown = () => {
    later = undefined // the next opening asks anew
  }
  const newLater = () =>
    lazy(async () => {
      const asked = code.load().catch(() => {}) // Waiting says so
      // the start has its own picture, which stays until the first screen is whole
      await (drawn ? Promise.race([asked, new Promise((r) => setTimeout(r, HOLD_MS))]) : asked)
      return { default: code.Part ?? ((part: P) => <Waiting code={code} part={part} onShown={onShown} />) }
    }) as ComponentType<P>
  return Object.assign(
    (props: P) => {
      // the same for as long as it is open: another one would start it over
      const [Screen] = useState(() => {
        if (code.Part) return code.Part
        later ??= newLater()
        return later
      })
      return <Screen {...props} />
    },
    { load: code.load },
  )
}
