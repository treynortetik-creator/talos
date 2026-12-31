// The Browser screen: the agent's own browser on the Mac, live (the same one the agent uses), in a browser, on the phone app and on
// a computer's main area (the route /browser, a link beside Terminal in the sidebar and the phone menu). The screen is FIXED app UI:
// nothing an agent writes can open it, fill in its address bar or press a key in it. Opening it is one signed `browser.open` for one
// view; closing it, leaving the screen or losing the connection ends the view, and opening again is a new view. A page that says the
// Mac's browser is not running asks for it again by itself, and shows it once it runs.
//
// The screen shows the latest frame (nothing is stored: features/browser/session.ts), a tab strip, back, forward, reload and an
// address bar. The owner's pointer and keys go through session.act into input.ts (at most once, a Not sent line when one does not).
import { BROWSER_CLICK_MODS_FEATURE, BROWSER_POINT_FEATURE, BROWSER_VIEW_FEATURE } from '@talos-app/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { Button } from '../../ui/button.tsx'
import { cn } from '../../ui/cn.ts'
import { useFreeArea } from '../terminal/remote/viewport.ts'
import { BrowserBar } from './BrowserBar.tsx'
import { BrowserStage } from './BrowserStage.tsx'
import { canvasSink } from './canvasSink.ts'
import type { BrowserInputState } from './input.ts'
import { PhoneTyping } from './PhoneTyping.tsx'
import { BrowserSession, type BrowserViewState } from './session.ts'
import { usePoint } from './usePoint.ts'
import { BROWSER_WORDS, notSentWords } from './words.ts'

/** A touch device (a phone or tablet): it types with its own keyboard through a hidden input. */
const isTouch = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

/** Why the browser cannot be opened now, in words; null when it can. */
export function useBrowserUnavailable(): string | null {
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const macHas = useTalos((s) => s.presence.features?.includes(BROWSER_VIEW_FEATURE) === true)
  const known = useTalos((s) => s.presence.features !== undefined)
  const relayHas = useTalos((s) => s.relayFeatures.includes(BROWSER_VIEW_FEATURE))
  const pinned = useTalos((s) => s.devicePinned)
  const readySeq = useTalos((s) => s.readySeq ?? 0)
  if (!pinned) return BROWSER_WORDS.unpinned
  if (readySeq > 0 && !relayHas) return BROWSER_WORDS.relayNeedsUpdate
  if (!macOnline) return BROWSER_WORDS.macAway
  if (known && !macHas) return BROWSER_WORDS.needsUpdate
  return null
}

export default function BrowserScreen({ embedded = false }: { embedded?: boolean }) {
  const client = useTalosClient()
  const unavailable = useBrowserUnavailable()
  const connection = useTalos((s) => s.connection)
  const online = useTalos((s) => s.presence.bridge_online)
  const superseded = useTalos((s) => s.presence.superseded)
  /** Which helper on the Mac is there: a new one that takes over within a second never shows as offline. */
  const helper = useTalos((s) => s.presence.features_at)
  // a click's `mods` go only when the relay AND the Mac list them: both parse strictly, and an older one refuses the click
  const clickMods = useTalos(
    (s) =>
      s.presence.features?.includes(BROWSER_CLICK_MODS_FEATURE) === true &&
      s.relayFeatures.includes(BROWSER_CLICK_MODS_FEATURE),
  )
  const [view, setView] = useState<BrowserViewState>({ phase: 'idle' })
  const [input, setInput] = useState<BrowserInputState>({ waiting: 0, notSent: 0 })
  const [keyboard, setKeyboard] = useState(false)
  const touch = useMemo(isTouch, [])
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const phoneInput = useRef<HTMLInputElement>(null)
  const autoOpened = useRef(false)
  /** One fresh open after the Mac went away or the connection dropped before the first picture. */
  const retry = useRef(false)
  const openedOn = useRef(helper)
  const phase = useRef(view.phase)
  phase.current = view.phase
  /** The box the picture is shown in, in the screen's own pixels. */
  const boxNow = useCallback(() => {
    const box = rootRef.current?.getBoundingClientRect()
    const scale = typeof window === 'undefined' ? 1 : Math.min(2, window.devicePixelRatio || 1)
    return { maxW: (box?.width || 1280) * scale, maxH: (box?.height || 800) * scale }
  }, [])
  /** The page may ask by itself for a browser that was not running: only while somebody can see it and the Mac can be reached. */
  const mayAsk = useRef(false)
  mayAsk.current = connection === 'online' && unavailable === null && !superseded
  const session = useMemo(
    () =>
      new BrowserSession({
        client,
        sink: canvasSink(() => canvasRef.current),
        onView: setView,
        onInput: setInput,
        againBox: () => (mayAsk.current && document.visibilityState === 'visible' ? boxNow() : null),
      }),
    [client, boxNow],
  )

  // Leaving the screen ends the view; the Mac is told.
  useEffect(() => () => session.dispose(), [session])
  // The relay closes a view with its socket, and such a view is never reopened by itself.
  useEffect(() => {
    if (connection === 'online') return
    if (phase.current === 'opening') retry.current = true
    session.connectionLost()
  }, [connection, session])

  const open = useCallback(
    (install = false) => {
      if (unavailable) return
      retry.current = false
      openedOn.current = helper
      const { maxW, maxH } = boxNow()
      setInput({ waiting: 0, notSent: 0 })
      setKeyboard(false)
      void session.start(maxW, maxH, install)
    },
    [session, unavailable, boxNow, helper],
  )

  // A shutdown can end the view before the Mac goes offline. A direct replacement never goes offline: another helper is there.
  const resumeOnReturn = view.phase === 'ended' && view.resumeOnReturn
  useEffect(() => {
    if (superseded || view.phase === 'idle') retry.current = false
    else if (resumeOnReturn && (!online || helper !== openedOn.current)) retry.current = true
    const visibility = () => {
      if (document.visibilityState !== 'visible') {
        // Close only our view. The Mac stops this screencast and keeps the browser and its tabs. An install sends no
        // pictures, and a new view could not join it: it goes on until its first picture.
        if (session.id && view.phase !== 'installing') {
          autoOpened.current = false
          session.close()
          // Release the pixels and keep the old page out of sight while the fresh view opens.
          if (canvasRef.current) canvasRef.current.width = 0
        }
        return
      }
      if (connection !== 'online' || unavailable || superseded) return
      if (!autoOpened.current && view.phase === 'idle') {
        autoOpened.current = true
        open()
      } else if (view.phase === 'ended' && retry.current) open()
    }
    visibility()
    document.addEventListener('visibilitychange', visibility)
    return () => document.removeEventListener('visibilitychange', visibility)
  }, [view.phase, resumeOnReturn, online, helper, superseded, open, connection, unavailable, session])

  const live = view.phase === 'watching' || view.phase === 'opening'
  // a view that opens by itself later does not bring the phone's keyboard up with it
  useEffect(() => {
    if (view.phase === 'ended') setKeyboard(false)
  }, [view.phase])
  const kb = keyboard && touch && live
  // a phone shows the panel full-screen: the bottom bar steps aside, and with the keyboard up the screen sits on it
  useEffect(() => {
    if (!touch || !live) return
    const root = document.documentElement
    root.dataset.termFull = 'open'
    return () => {
      delete root.dataset.termFull
    }
  }, [touch, live])
  const free = useFreeArea(kb)

  // A key sent down must come up: the window losing focus (Cmd+Tab) takes the keyups with it, like the stage losing focus.
  useEffect(() => {
    const letGo = () => session.releaseKeys()
    window.addEventListener('blur', letGo)
    return () => window.removeEventListener('blur', letGo)
  }, [session])

  const act = useCallback((ev: Parameters<BrowserSession['act']>[0]) => void session.act(ev), [session])
  const canPoint = useTalos(
    (s) =>
      s.presence.features?.includes(BROWSER_POINT_FEATURE) === true && s.relayFeatures.includes(BROWSER_POINT_FEATURE),
  )
  const url = view.phase === 'watching' ? view.url : ''
  const title = view.phase === 'watching' ? view.title : ''
  const lost = notSentWords(input.notSent)
  const w = view.phase === 'watching' ? view.w : 0
  const h = view.phase === 'watching' ? view.h : 0
  const enabled = canPoint && w > 0 && /^https?:\/\//.test(session.picture.url)
  const picker = usePoint(session, canvasRef, enabled)

  return (
    <div
      ref={rootRef}
      data-testid="browser-panel"
      data-phase={view.phase}
      className={cn('relative flex min-h-0 min-w-0 flex-col', free ? 'fixed inset-x-0 z-40 bg-bg' : 'h-full')}
      style={free ? { top: free.top, height: free.height } : undefined}
    >
      {live ? (
        <BrowserBar
          status={view.phase === 'opening' ? BROWSER_WORDS.opening : (picker.frozen?.title ?? title)}
          url={picker.frozen?.url ?? url}
          pointing={picker.active}
          hint={picker.hint || (touch ? BROWSER_WORDS.tapPart : BROWSER_WORDS.clickPart)}
          onPoint={
            enabled
              ? () => {
                  setKeyboard(false)
                  session.releaseKeys()
                  picker.toggle()
                }
              : undefined
          }
          tabs={view.phase === 'watching' ? view.tabs : []}
          act={(ev) => {
            picker.stop()
            act(ev)
          }}
          embedded={embedded}
          onClose={() => session.close()}
        />
      ) : (
        <StateCard
          words={
            unavailable ??
            (view.phase === 'ended'
              ? view.words
              : view.phase === 'installing'
                ? BROWSER_WORDS.installing(view.pct)
                : null)
          }
          again={view.phase === 'ended'}
          installing={view.phase === 'installing' && unavailable === null ? view.pct : null}
          installMb={view.phase === 'ended' ? (view.installMb ?? null) : null}
          disabled={unavailable !== null}
          embedded={embedded}
          onOpen={() => open()}
          onInstall={() => open(true)}
        />
      )}
      <BrowserStage
        canvasRef={canvasRef}
        w={picker.frozen?.w ?? w}
        h={picker.frozen?.h ?? h}
        shown={live}
        touch={touch}
        clickMods={clickMods}
        picker={picker.active ? { ...picker, preparing: !picker.frozen } : undefined}
        act={act}
        onBlur={() => session.releaseKeys()}
      />
      {live && lost && (
        <p
          role="status"
          data-testid="browser-not-sent"
          className="shrink-0 border-t border-line bg-surface px-4 py-2 text-sm font-medium text-warn"
        >
          {lost}
        </p>
      )}
      {touch && live && !picker.active && (
        <PhoneTyping inputRef={phoneInput} keyboard={kb} onKeyboard={setKeyboard} act={act} />
      )}
    </div>
  )
}

function StateCard({
  words,
  again,
  installing,
  installMb,
  disabled,
  embedded,
  onOpen,
  onInstall,
}: {
  words: string | null
  again: boolean
  /** The percent of the install the Mac is running for this view; null when none is. */
  installing: number | null
  /** The browser is missing and the Mac can install it: about this many MB. */
  installMb: number | null
  disabled: boolean
  /** In the pane column: the pane's own title bar names it. */
  embedded: boolean
  onOpen(): void
  onInstall(): void
}) {
  return (
    <section
      data-testid="browser-state"
      aria-labelledby="browser-state-title"
      className="m-4 flex flex-col gap-3 rounded-card border border-line bg-surface p-4"
    >
      {embedded ? (
        <span id="browser-state-title" className="sr-only">
          {BROWSER_WORDS.title}
        </span>
      ) : (
        <h1 id="browser-state-title" className="text-md font-semibold text-text">
          {BROWSER_WORDS.title}
        </h1>
      )}
      {words && (
        <p role="status" data-testid="browser-state-words" className="text-md text-text-2">
          {words}
        </p>
      )}
      {installing !== null ? (
        <div
          role="progressbar"
          aria-label={BROWSER_WORDS.installing(installing)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={installing}
          data-testid="browser-install-progress"
          className="h-2 w-full overflow-hidden rounded-full bg-line"
        >
          <div className="h-full bg-accent transition-[width]" style={{ width: `${installing}%` }} />
        </div>
      ) : installMb !== null ? (
        <Button
          data-testid="browser-install"
          aria-disabled={disabled}
          className={cn(disabled && 'opacity-50')}
          onClick={onInstall}
        >
          {BROWSER_WORDS.installButton(installMb)}
        </Button>
      ) : (
        <Button
          data-testid="browser-open"
          aria-disabled={disabled}
          className={cn(disabled && 'opacity-50')}
          onClick={onOpen}
        >
          {again ? BROWSER_WORDS.openAgain : BROWSER_WORDS.open}
        </Button>
      )}
    </section>
  )
}
