// The Terminal screen in a browser and in the iPhone app (the Mac app keeps its native terminal; TerminalScreen routes here when
// it is not in that app): a read-only view of the agent's tmux pane, Main's or a thread's own.
//
// A second fixed card, "Type into your agent's terminal" (its own tap, never an upgrade in place): in a type view the keys go to
// the pane, on a computer by typing in the terminal, on a phone by its own keyboard through a hidden input and a key strip (PhoneTyping).
// A third, "Open a shell on your Mac" (only when the Mac lists term-shell/1): a login shell the Mac app runs, with a red bar and the
// typing controls (Hide typing is there for a password, off to start: what is typed stays visible). It opens from a tap on that card,
// or from the owner's tap on the play button of a command in a chat, which then runs in it (runOnMac.ts).
// The cards are FIXED app UI. Nothing an agent writes can make, fill in or point at them: there is no agent card, no deep link, no
// query, no notification button that opens them, and nothing here reads the URL. One tap on Watch is one view. Before the tap nothing
// is asked of the Mac. After it the terminal is xterm.js, read-only; closing it, leaving the screen, or losing the connection ends the view.
//
// The ways IN to this screen are the menu's Terminal entry and a message's "Open terminal" action (features/terminal/openTerminal.ts).
// Both only bring the owner to the cards: neither picks a card, a target or a tier, and nothing they carry is read here.
import { TERM_SHELL_FEATURE } from '@talos-app/protocol'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../../lib/client.ts'
import { usePrivateDetailsHidden } from '../../../lib/privateDetails.ts'
import { Button } from '../../../ui/button.tsx'
import { cn } from '../../../ui/cn.ts'
import { PHONE_QUERY, useMediaQuery } from '../../settings/useMedia.ts'
import { useWorkersStatus } from '../../thread-sessions/store.ts'
import { useAgentName } from '../../threads/useThreads.ts'
import { terminalLabels } from '../sessions.ts'
import { bufferedSink } from './buffered.ts'
import type { InputState } from './input.ts'
import { PhoneTyping } from './PhoneTyping.tsx'
import { QuoteInChat } from './QuoteInChat.tsx'
import { type RunPhase, ShellRun, takeOver } from './runOnMac.ts'
import { secondsLeft, TermSession, type TermView } from './session.ts'
import { type Target, TermCards } from './TermCards.tsx'
import { TermHeader, TermTop } from './TermHeader.tsx'
import { terminalTargets } from './targets.ts'
import { useWhyUnavailable } from './unavailable.ts'
import { usePhoneScreen } from './usePhoneScreen.ts'
import {
  maybeWords,
  notSentWords,
  RUN_WORDS,
  runEndedWords,
  shellLine,
  TERM_WORDS,
  terminalTitle,
  timeLeft,
  typingLine,
} from './words.ts'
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
  const why = useWhyUnavailable(kind)
  return why && TERM_WORDS[why]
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
  const hidden = usePrivateDetailsHidden()
  const labels = useMemo(() => terminalLabels(targets, hidden), [targets, hidden])
  const agent = useAgentName()
  const unavailable = useUnavailable()
  const typeUnavailable = useUnavailable('type')
  const shellUnavailable = useUnavailable('shell')
  const runWhy = useWhyUnavailable('shell')
  const runUnavailable = runWhy && RUN_WORDS[runWhy]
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
  // the terminal last opened here, so the cards come back on it
  const lastTarget = useRef<string | undefined>(undefined)
  // the phone's keyboard is up exactly while the hidden input has focus
  const phoneInput = useRef<HTMLInputElement>(null)
  const [keyboard, setKeyboard] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // the command a play button in a chat brought here, and how far it is
  const navigate = useNavigate()
  const { key: visit, state: carried } = useLocation()
  const phone = useMediaQuery(PHONE_QUERY)
  /** Out of the terminal, to the chat it was opened from. The keyboard goes down first. */
  const leave = () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    // opened by its address: there is nothing behind it
    if (visit === 'default' || window.history.state?.idx === 0) navigate('/threads', { replace: true })
    else navigate(-1)
  }
  const token = (carried as { run?: unknown } | null)?.run
  const [run, setRun] = useState<string | null>(null)
  const [runPhase, setRunPhase] = useState<RunPhase>('waiting')
  const taken = useRef<{ visit: string; script: string | null } | null>(null)
  const runner = useRef<ShellRun | null>(null)
  const keys = useRef({ ...input, output: 0 })
  // what the terminal has been given: pieces, when the last came, and how many are not drawn yet
  const output = useRef({ count: 0, at: 0, undrawn: 0 })
  // what the Mac sends before xterm has loaded is held, up to 1 MiB: past that, or if xterm never loads, the view ends with words
  const sink = useMemo(() => bufferedSink(1024 * 1024, () => abortRef.current(TERM_WORDS.loadFailed)), [])
  const abortRef = useRef<(words: string) => void>(() => {})
  const session = useMemo(
    () =>
      new TermSession({
        client,
        sink: {
          ...sink.sink,
          write: (bytes, done) => {
            const o = output.current
            output.current = { count: o.count + 1, at: Date.now(), undrawn: o.undrawn + 1 }
            sink.sink.write(bytes, () => {
              output.current.undrawn--
              done()
            })
          },
        },
        onView: setView,
        onInput: (s) => {
          keys.current = { ...s, output: output.current.count }
          setInput(s)
        },
        visible: () => document.visibilityState === 'visible',
      }),
    [client, sink],
  )
  abortRef.current = (w) => session.abort(w)
  /** The owner's own keys, from the terminal or the phone's keyboard. */
  const typeKeys = useCallback(
    (bytes: Uint8Array) => (runner.current ? runner.current.type(bytes) : session.type(bytes)),
    [session],
  )
  const boxRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const mounted = useRef<MountedTerminal | null>(null)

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
    mountTerminal(
      host,
      sizeRef.current,
      typing
        ? {
            send: (bytes) => void typeKeys(bytes),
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
        session.abort(TERM_WORDS.loadFailed)
      })
    return () => {
      gone = true
      sink.detach()
      mounted.current = null
      setSelected('')
      m?.dispose()
    }
  }, [watching, typing, touch, sink, session, typeKeys])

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

  // The command goes in once the shell waits for one (runOnMac.ts). One that arrived cut is dropped with its shell, still inside the paste.
  const lagging = useRef(false)
  lagging.current = view.phase === 'watching' && view.lagging
  useEffect(() => {
    if (!run || !shellOpen) return
    const r = new ShellRun({
      script: run,
      atPrompt: () => !lagging.current && output.current.undrawn === 0 && mounted.current?.atPrompt() === true,
      output: () => output.current,
      keys: () => keys.current,
      send: (bytes) => session.type(bytes),
      onPhase: (p) => {
        setRunPhase(p)
        if (p === 'cut') session.abort(RUN_WORDS.cut)
      },
      now: Date.now,
    })
    runner.current = r
    const t = setInterval(() => r.tick(), 50)
    return () => {
      clearInterval(t)
      runner.current = null
    }
  }, [run, shellOpen, session])

  // the header's time left follows the clock, a few times a minute
  useEffect(() => {
    if (view.phase !== 'watching') return
    const t = setInterval(() => setNow(Date.now()), 10_000)
    return () => clearInterval(t)
  }, [view.phase])

  const onStart = useCallback(
    (target: string, tier: 'view' | 'type' | 'shell') => {
      if (tier === 'shell' ? shellUnavailable : tier === 'type' ? typeUnavailable : unavailable) return
      if (tier !== 'shell') lastTarget.current = target
      setNow(Date.now())
      setAsked(tier)
      setInput({ waiting: 0, notSent: 0, maybe: 0, rateLimited: false })
      setTooLong(false)
      setKeyboard(false)
      void session.start(target, tier)
    },
    [session, unavailable, typeUnavailable, shellUnavailable],
  )
  // A play button brought the owner here: the tap was on that button, so its shell opens at once, one time (the token is spent).
  const startRef = useRef(onStart)
  startRef.current = onStart
  // The menu's Terminal after such a shell ended: the cards again, not what became of the last command.
  const cardsRef = useRef(() => {})
  cardsRef.current = () => {
    if (!run || watching) return
    setRun(null)
    session.close()
  }
  useEffect(() => {
    if (taken.current?.visit !== visit) taken.current = { visit, script: takeOver(token) }
    const script = taken.current.script
    if (!script) return cardsRef.current()
    setRun(script)
    const t = setTimeout(() => startRef.current('shell', 'shell'), 0)
    return () => clearTimeout(t)
  }, [visit, token])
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
    // on a phone the way out stays at the top while the cards scroll under it
    const page = (body: ReactNode) =>
      phone ? (
        <div className="flex h-full min-h-0 flex-col">
          <TermTop onBack={leave} />
          <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
        </div>
      ) : (
        body
      )
    if (run) {
      const words = view.phase === 'ended' ? runEndedWords(runPhase, session.why, view.words) : runUnavailable
      return page(
        <div className="mx-auto flex w-full max-w-md flex-col gap-4 p-6">
          <p role="status" data-testid="terminal-run-ended" className="text-md text-text">
            {words ?? TERM_WORDS.opening}
          </p>
          <Button data-testid="terminal-run-back" onClick={leave}>
            {RUN_WORDS.back}
          </Button>
        </div>,
      )
    }
    return page(
      <TermCards
        ref={typeButton}
        targets={labels}
        words={view.phase === 'ended' ? view.words : null}
        unavailable={unavailable}
        typeUnavailable={typeUnavailable}
        shellListed={shellListed}
        shellUnavailable={shellUnavailable}
        onStart={onStart}
        again={view.phase === 'ended'}
        last={lastTarget.current}
      />,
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
        ? `${view.lagging ? `${TERM_WORDS.catchingUp} · ` : ''}${shell ? shellLine(left) : typingLine(touch ? 'phone' : 'browser', left)}`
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
        free ? 'fixed inset-x-0 z-40 bg-bg pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]' : 'h-full',
      )}
      style={free ? { top: free.top, height: free.height } : undefined}
    >
      <TermHeader
        compact={compact}
        accent={typeView ? (shell ? 'shell' : 'type') : null}
        title={shell ? TERM_WORDS.shellTitle : terminalTitle(labels.find((t) => t.id === view.target)?.name ?? agent)}
        status={status}
        // a wide screen has its sidebar, except while the keyboard is up: this covers it then
        onBack={phone || free ? leave : null}
        onWatchOnly={typeView && !shell ? onWatchOnly : null}
        onClose={() => {
          session.close()
          if (run) leave()
        }}
      />
      {run && (runPhase === 'waiting' || runPhase === 'busy') && (
        <p
          role="status"
          data-testid="terminal-run-status"
          className={cn(
            'shrink-0 border-b border-line bg-surface px-4 py-2 text-sm',
            runPhase === 'busy' ? 'font-medium text-warn' : 'text-text-2',
          )}
        >
          {runPhase === 'busy' ? RUN_WORDS.busy : RUN_WORDS.waiting}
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
            return typeKeys(b)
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
