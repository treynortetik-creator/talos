// The Terminal screen in a browser and in the iPhone app (the Mac app keeps its native terminal; TerminalScreen routes here when
// it is not in that app). Piece 1 of the remote terminal: a read-only view of the agent's tmux pane, Main's or a thread's own.
//
// Piece 3 adds a third fixed card, "Open a shell on your Mac" (only when the Mac lists term-shell/1): a login shell the Mac app runs, with a
// red bar and the typing controls (Hide typing is there for a password, off to start: what is typed stays visible). Like the others it opens only from a tap on that card on this screen: no deep
// link, query, notification action or agent card can open or prefill it, and nothing here reads the URL.
//
// Piece 2 adds the type tier: a second fixed card, "Type into your agent's terminal" (its own tap, never an upgrade in place), and in a
// type view the keys go to the pane: on a computer by typing in the terminal, on a phone by its own keyboard through a hidden input and a key strip (PhoneTyping).
// The card is FIXED app UI. Nothing an agent writes can make, fill in or point at it: there is no agent card, no deep link and no
// notification button that opens it, and one tap on Watch is one view. Before the tap nothing is asked of the Mac. After it the
// terminal is xterm.js, read-only; closing it, leaving the screen, or losing the connection ends the view.
//
// The ways IN to this screen are the menu's Terminal entry and a message's "Open terminal" action (features/terminal/openTerminal.ts).
// Both only bring the owner to the cards: neither picks a card, a target or a tier, and nothing they carry is read here.
import { TERM_SHELL_FEATURE, TERM_TYPE_FEATURE, TERM_VIEW_FEATURE } from '@talos-app/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../../lib/client.ts'
import { Button } from '../../../ui/button.tsx'
import { cn } from '../../../ui/cn.ts'
import { useWorkersStatus } from '../../thread-sessions/store.ts'
import { useAgentName } from '../../threads/useThreads.ts'
import { bufferedSink } from './buffered.ts'
import type { InputState } from './input.ts'
import { PhoneTyping } from './PhoneTyping.tsx'
import { QuoteInChat } from './QuoteInChat.tsx'
import { secondsLeft, TermSession, type TermView } from './session.ts'
import { type Target, TermCards } from './TermCards.tsx'
import { TermHeader } from './TermHeader.tsx'
import { terminalTargets } from './targets.ts'
import { usePhoneScreen } from './usePhoneScreen.ts'
import { maybeWords, notSentWords, TERM_WORDS, terminalTitle, timeLeft, typingLine } from './words.ts'
import { FONT_MAX, type MountedTerminal, mountTerminal } from './xtermMount.ts'

/** A touch device (a phone or tablet): it types with the phone's own keyboard through a hidden input and a key strip, not in the terminal. */
const isTouch = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

/** Main, every thread whose own session is running, and every dedicated SDK thread (targets.ts). */
function useTargets(): Target[] {
  const status = useWorkersStatus()
  const threads = useTalos((s) => s.threads)
  const agent = useAgentName()
  return useMemo(() => terminalTargets(status, threads, agent), [status, threads, agent])
}

/** Why the card cannot be used now, in words; null when it can. */
function useUnavailable(kind: 'view' | 'type' | 'shell' = 'view'): string | null {
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const feature = kind === 'shell' ? TERM_SHELL_FEATURE : kind === 'type' ? TERM_TYPE_FEATURE : TERM_VIEW_FEATURE
  const macHas = useTalos((s) => s.presence.features?.includes(feature) === true)
  const known = useTalos((s) => s.presence.features !== undefined)
  const relayHas = useTalos((s) => s.relayFeatures.includes(feature))
  const pinned = useTalos((s) => s.devicePinned)
  const readySeq = useTalos((s) => s.readySeq ?? 0)
  if (!pinned) return TERM_WORDS.unpinned
  if (readySeq > 0 && !relayHas) return TERM_WORDS.relayNeedsUpdate
  if (!macOnline) return TERM_WORDS.macAway
  if (known && !macHas) return TERM_WORDS.needsUpdate
  return null
}

/** How many columns and rows of the biggest font fit a box (the shell's own size: the font stays readable instead of shrinking to fit 80 columns). */
export function shellSizeFor(width: number, height: number): { cols: number; rows: number } | null {
  if (!(width > 0) || !(height > 0)) return null
  const cols = Math.floor((width - 16) / (FONT_MAX * 0.6))
  const rows = Math.floor((height - 16) / (FONT_MAX * 1.25))
  return { cols: Math.max(20, Math.min(500, cols)), rows: Math.max(5, Math.min(200, rows)) }
}

export default function RemoteTerminalScreen() {
  const client = useTalosClient()
  const targets = useTargets()
  const agent = useAgentName()
  const unavailable = useUnavailable()
  const typeUnavailable = useUnavailable('type')
  const shellUnavailable = useUnavailable('shell')
  // the shell card exists only for a Mac that lists term-shell/1 (an older one has no shell to offer)
  const shellListed = useTalos((s) => s.presence.features?.includes(TERM_SHELL_FEATURE) === true)
  const connection = useTalos((s) => s.connection)
  const [view, setView] = useState<TermView>({ phase: 'idle' })
  const [input, setInput] = useState<InputState>({ waiting: 0, notSent: 0, maybe: 0, rateLimited: false })
  const [tooLong, setTooLong] = useState(false)
  // the text the owner has selected in the terminal now (for "Quote in chat")
  const [selected, setSelected] = useState('')
  // what the owner asked for on the last tap: the terminal is mounted for typing only when it was the type card
  const [asked, setAsked] = useState<'view' | 'type' | 'shell'>('view')
  const touch = useMemo(isTouch, [])
  const typeButton = useRef<HTMLButtonElement>(null)
  // the phone's keyboard is up exactly while the hidden input has focus
  const phoneInput = useRef<HTMLInputElement>(null)
  const [keyboard, setKeyboard] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // what the Mac sends before xterm has loaded is held, up to 1 MiB: past that, or if xterm never loads, the view ends with words
  const sink = useMemo(() => bufferedSink(1024 * 1024, () => abortRef.current(TERM_WORDS.loadFailed)), [])
  const abortRef = useRef<(words: string) => void>(() => {})
  const session = useMemo(
    () =>
      new TermSession({
        client,
        sink: sink.sink,
        onView: setView,
        onInput: setInput,
        visible: () => document.visibilityState === 'visible',
      }),
    [client, sink],
  )
  abortRef.current = (w) => session.abort(w)
  const boxRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const mounted = useRef<MountedTerminal | null>(null)
  const [loadError, setLoadError] = useState(false)

  // Leaving the screen ends the view; the control client on the Mac goes with its last viewer.
  useEffect(() => () => session.dispose(), [session])
  // The relay closes a view with its socket, and a closed view is never reopened by itself: watching again is a new tap.
  useEffect(() => {
    if (connection !== 'online') session.connectionLost()
  }, [connection, session])

  // xterm is loaded when the screen opens, and put in the page when a view starts.
  const watching = view.phase === 'watching' || view.phase === 'opening'
  const typing = asked !== 'view' && watching
  const size = view.phase === 'watching' ? { cols: view.cols, rows: view.rows } : { cols: 80, rows: 24 }
  const sizeRef = useRef(size)
  sizeRef.current = size
  useEffect(() => {
    const host = hostRef.current
    if (!watching || !host) return
    let gone = false
    let m: MountedTerminal | null = null
    setLoadError(false)
    mountTerminal(
      host,
      sizeRef.current,
      typing
        ? {
            send: (bytes) => void session.type(bytes),
            tooLong: () => setTooLong(true),
            coarse: touch,
          }
        : null,
    )
      .then((t) => {
        if (gone) return t.dispose()
        m = t
        mounted.current = t
        sink.attach(t.sink)
        t.onSelection(setSelected)
        const width = boxRef.current?.clientWidth
        if (width) t.fitTo(width)
        if (typing && !touch) t.focus()
      })
      .catch(() => {
        if (gone) return
        setLoadError(true)
        session.abort(TERM_WORDS.loadFailed)
      })
    return () => {
      gone = true
      sink.detach()
      mounted.current = null
      setSelected('')
      m?.dispose()
    }
  }, [watching, typing, touch, sink, session])

  // fit the pane's columns to the box, whenever the box or the pane changes
  const cols = view.phase === 'watching' ? view.cols : 0
  // biome-ignore lint/correctness/useExhaustiveDependencies: the pane's size is what asks for a new fit
  useEffect(() => {
    const box = boxRef.current
    if (!box || !watching) return
    const fit = () => mounted.current?.fitTo(box.clientWidth)
    fit()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(fit)
    ro.observe(box)
    return () => ro.disconnect()
  }, [watching, cols])

  // A shell is the owner's own pty: the window it is shown in decides its size (the agent's pane never does). The size is asked for
  // once the shell is open and again, a moment after the box stops changing, whenever the box changes.
  const shellOpen = view.phase === 'watching' && view.tier === 'shell'
  useEffect(() => {
    const box = boxRef.current
    if (!shellOpen || !box) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const ask = () => {
      const size = shellSizeFor(box.clientWidth, box.clientHeight)
      if (size) session.resize(size.cols, size.rows)
    }
    const later = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(ask, 250)
    }
    ask()
    if (typeof ResizeObserver !== 'function')
      return () => {
        if (timer) clearTimeout(timer)
      }
    const ro = new ResizeObserver(later)
    ro.observe(box)
    return () => {
      ro.disconnect()
      if (timer) clearTimeout(timer)
    }
  }, [shellOpen, session])

  // the header's time left follows the clock, a few times a minute
  useEffect(() => {
    if (view.phase !== 'watching') return
    const t = setInterval(() => setNow(Date.now()), 10_000)
    return () => clearInterval(t)
  }, [view.phase])

  const onStart = useCallback(
    (target: string, tier: 'view' | 'type' | 'shell') => {
      if (tier === 'shell' ? shellUnavailable : tier === 'type' ? typeUnavailable : unavailable) return
      setNow(Date.now())
      setAsked(tier)
      setInput({ waiting: 0, notSent: 0, maybe: 0, rateLimited: false })
      setTooLong(false)
      setKeyboard(false)
      void session.start(target, tier)
    },
    [session, unavailable, typeUnavailable, shellUnavailable],
  )
  /** Watch only: the type view is closed and a view-tier one is opened (a new open, not a change in place). */
  const onWatchOnly = useCallback(() => {
    const target = view.phase === 'idle' ? 'main' : view.target
    session.close()
    onStart(target, 'view')
  }, [session, view, onStart])
  /** Switch to typing: the view is closed and the type card is shown, to be tapped (never upgraded in place). */
  const onSwitch = useCallback(() => {
    session.close()
    setTimeout(() => typeButton.current?.focus(), 0)
  }, [session])

  const phoneType = touch && view.phase === 'watching' && view.tier !== 'view'
  const { kb, free, raiseKeyboard } = usePhoneScreen({ phoneType, keyboard, boxRef, phoneInput, mounted })

  if (view.phase !== 'watching' && view.phase !== 'opening') {
    return (
      <TermCards
        ref={typeButton}
        targets={targets}
        words={view.phase === 'ended' ? view.words : null}
        unavailable={unavailable}
        typeUnavailable={typeUnavailable}
        shellListed={shellListed}
        shellUnavailable={shellUnavailable}
        onStart={onStart}
        again={view.phase === 'ended'}
      />
    )
  }

  const shell = view.phase === 'watching' ? view.tier === 'shell' : asked === 'shell'
  const name = targets.find((t) => t.id === view.target)?.name ?? agent
  const left = view.phase === 'watching' ? timeLeft(secondsLeft(view, now)) : ''
  const typeView = view.phase === 'watching' ? view.tier !== 'view' : asked !== 'view'
  const status =
    view.phase === 'opening'
      ? TERM_WORDS.opening
      : typeView
        ? `${view.lagging ? `${TERM_WORDS.catchingUp} · ` : ''}${shell ? `${TERM_WORDS.shellStatus} · ${left}` : typingLine(touch ? 'phone' : 'browser', left)}`
        : `${view.lagging ? TERM_WORDS.catchingUp : TERM_WORDS.watching} · read-only · ${left}`
  const lost =
    [input.rateLimited ? TERM_WORDS.tooFast : null, notSentWords(input.notSent), maybeWords(input.maybe)]
      .filter(Boolean)
      .join(' ') || null
  // a phone in a type or shell view: a compact header, the whole height for the terminal, the phone's own keyboard to type
  const compact = phoneType
  return (
    <div
      data-testid="remote-terminal"
      data-tier={shell ? 'shell' : typeView ? 'type' : 'view'}
      className={cn(
        'relative flex min-h-0 min-w-0 flex-col',
        // while the keyboard is up the screen is exactly the part of the page it leaves free
        free ? 'fixed inset-x-0 z-40 bg-bg' : 'h-full',
      )}
      style={free ? { top: free.top, height: free.height } : undefined}
    >
      <TermHeader
        compact={compact}
        accent={typeView ? (shell ? 'shell' : 'type') : null}
        title={shell ? TERM_WORDS.shellTitle : terminalTitle(name)}
        status={status}
        onWatchOnly={typeView && !shell ? onWatchOnly : null}
        onClose={() => session.close()}
      />
      {loadError && (
        <p role="alert" className="px-4 py-3 text-sm text-danger">
          {TERM_WORDS.loadFailed}
        </p>
      )}
      <section
        ref={boxRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
        tabIndex={0}
        aria-label={
          shell ? TERM_WORDS.terminalLabelShell : typeView ? TERM_WORDS.terminalLabelTyping : TERM_WORDS.terminalLabel
        }
        data-testid="terminal-box"
        onKeyDown={
          phoneType
            ? (e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault()
                  raiseKeyboard()
                }
              }
            : undefined
        }
        className="min-h-0 min-w-0 flex-1 overflow-auto bg-[#0a0e10] p-2 [--scroll-ink:var(--on-chrome-2)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
      >
        <div ref={hostRef} data-testid="terminal-host" className="w-fit" />
      </section>
      <QuoteInChat target={view.target} name={name} shell={shell} text={selected} />
      {typeView && (lost || tooLong) && (
        <p
          role="status"
          data-testid="terminal-not-sent"
          className="shrink-0 border-t border-line bg-surface px-4 py-2 text-sm font-medium text-warn"
        >
          {tooLong ? TERM_WORDS.tooLong : lost}
        </p>
      )}
      {phoneType && (
        <PhoneTyping
          inputRef={phoneInput}
          keyboard={kb}
          onKeyboard={setKeyboard}
          send={(b) => {
            setTooLong(false)
            return session.type(b)
          }}
          applicationCursorKeys={() => mounted.current?.applicationCursorKeys() ?? false}
          onTooLong={() => setTooLong(true)}
        />
      )}
      {typeView ? null : (
        <div className="flex shrink-0 flex-col gap-2 border-t border-line bg-surface px-4 py-3">
          <p className="text-sm text-text-2">{typeUnavailable ? TERM_WORDS.footer : TERM_WORDS.typeFooterWatch}</p>
          {!typeUnavailable && (
            <Button data-testid="terminal-switch-typing" onClick={onSwitch}>
              {TERM_WORDS.switchToTyping}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
