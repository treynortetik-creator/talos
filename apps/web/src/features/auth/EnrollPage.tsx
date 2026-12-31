// `/enroll#code` (spec 8.2, 5.3). Two halves: passkey, then the device key bound to the code. The code lives in the URL
// fragment only, and a pasted one only in this page's memory (#2209). On iOS outside the Home Screen app the code is NOT
// consumed: the page offers [Copy link] and shows the steps (IphoneSteps.tsx).
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { failure } from '../../lib/failure.ts'
import {
  AGENT_IS_HERE,
  CONNECT_THIS_MAC,
  hostWords,
  MAC_APP_CONNECT,
  macPhoneLink,
  PAIR_WAYS,
  USE_A_LINK,
  useHost,
} from '../../lib/hostWords.ts'
import { createHttp } from '../../lib/http.ts'
import { canAskNewPairCode, takeAskedCode } from '../../lib/native/newPairCode.ts'
import { getShell, inShell } from '../../lib/native/shell.ts'
import { isNativeShell } from '../../lib/native.ts'
import { getPlatform } from '../../lib/platform.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { useStorage } from '../../lib/storageContext.tsx'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button, Input } from '../../ui/index.ts'
import { AskNewCode, Card, EnrollConfirm, EnrollDeadEnd, pairNames, ScanButton } from './EnrollCards.tsx'
import { IphoneConnect, IphoneInstall } from './IphoneSteps.tsx'
import { EnrollError, parseSetupLink, runEnrollment, SETUP_FAILED } from './passkeys.ts'
import { CONFIRM_WAIT_MS, dropOlderLink, pendingId, readPending, usePendingConfirm } from './pendingConfirm.ts'
import { retryPendingWipe, useSession } from './session.ts'
import { useLeaveIfPaired } from './stillPaired.ts'

type Step =
  | { kind: 'ios-install' }
  | { kind: 'paste'; error?: string }
  | { kind: 'ready' }
  | { kind: 'running' }
  | { kind: 'confirm'; id: string; words: string[]; deviceId: string; deadline: number }
  | { kind: 'timeout'; id: string; words: string[]; deviceId: string }
  | { kind: 'denied' }
  | { kind: 'expired'; why?: string | undefined }
  | { kind: 'error'; message: string; why?: string | undefined }
  | { kind: 'done' }

const http = createHttp()

const toTimeout = (s: Step): Step =>
  s.kind === 'confirm' ? { kind: 'timeout', id: s.id, words: s.words, deviceId: s.deviceId } : s

export { CONFIRM_WAIT_MS }

/** This device is pinned: open the queue, and refresh /api/me. */
async function markPaired(client: SocketClient) {
  client.setPinned?.(true)
  await useSession.getState().refresh()
}

type FollowRefs = {
  ios: boolean
  installed: boolean
  run: RefObject<number>
  codeNow: RefObject<string | null>
  stepNow: RefObject<Step>
  homeTimer: RefObject<ReturnType<typeof setTimeout> | undefined>
  show: (code: string | null, step: Step) => void
}

// Only the address fragment changes, so the page is not reloaded. A new link is followed and whatever the old code was doing
// is dropped. Back to the bare address before pairing started brings the entry form back; a pairing that is already running
// or waiting for the Mac's answer is left alone.
function useFollowSetupLink({ ios, installed, run, codeNow, stepNow, homeTimer, show }: FollowRefs) {
  useEffect(() => {
    const onHash = () => {
      const c = parseSetupLink(location.hash)
      if (!c && codeNow.current && stepNow.current.kind === 'ready') return show(null, { kind: 'paste' })
      if (!c || c === codeNow.current) return
      const s = stepNow.current // after a reload the page knows a pasted code only by its id
      if ((s.kind === 'confirm' || s.kind === 'timeout') && s.id === pendingId(c)) return
      run.current++
      clearTimeout(homeTimer.current) // the redirect belongs to the pairing that scheduled it, not to this new link
      show(c, ios && !installed ? { kind: 'ios-install' } : { kind: 'ready' })
    }
    addEventListener('hashchange', onHash)
    return () => removeEventListener('hashchange', onHash)
  }, [ios, installed, run, codeNow, stepNow, homeTimer, show])
}

// The iPhone app says so (`talosConnect`, then `talos:connect` when it comes late) after the owner pressed Connect on
// this code, and only then does pairing start without Continue. The word is used up even when the page is past 'ready',
// so a later 'ready' asks again. In the Mac app the press is Connect this Mac (or Start again) in this window, and the code is
// the app's own answer to it (newPairCode.ts).
function useConnectWord(code: string | null, ready: boolean, start: (code: string) => Promise<void>) {
  useEffect(() => {
    if (code && takeAskedCode(code) && ready) void start(code)
    if (!isNativeShell()) return
    const go = () => {
      const w = window as { talosConnect?: unknown }
      if (!code || w.talosConnect !== code) return
      delete w.talosConnect
      if (ready) void start(code)
    }
    go()
    addEventListener('talos:connect', go)
    return () => removeEventListener('talos:connect', go)
  })
}

export function EnrollPage() {
  const nav = useNavigate()
  const storage = useStorage()
  const client = useTalosClient() as Partial<SocketClient> & ReturnType<typeof useTalosClient>
  const agent = useTalos((s) => s.config?.agent.name) ?? 'Talos'
  const host = useHost()
  const platform = getPlatform()
  const ios = platform.isIos()
  const installed = platform.installState() === 'installed'
  const shell = inShell()
  const macApp = getShell() !== null
  const { computer, device } = pairNames()
  const [code, setCode] = useState<string | null>(() => parseSetupLink(location.hash))
  const [pasted, setPasted] = useState('')
  const [byLink, setByLink] = useState((useLocation().state as { byLink?: boolean } | null)?.byLink === true)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [step, setStep] = useState<Step>(() => {
    if (ios && !installed) return { kind: 'ios-install' }
    const link = parseSetupLink(location.hash)
    return readPending(link) ?? (link ? { kind: 'ready' } : { kind: 'paste' })
  })

  const run = useRef(0) // which attempt is current: a new code makes an older attempt's answer stale
  const codeNow = useRef(code)
  codeNow.current = code
  const stepNow = useRef(step)
  stepNow.current = step
  const homeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined) // the success screen's redirect Home

  // A new code can arrive while this page is open (the Mac's "Make a new code", or Start again), or Back can drop the link.
  const show = useCallback((c: string | null, next: Step) => {
    setCode(c)
    setPasted('')
    setCopied(false) // the clipboard still holds the previous link
    setCopyFailed(false)
    setStep(next)
  }, [])
  useFollowSetupLink({ ios, installed, run, codeNow, stepNow, homeTimer, show })
  useEffect(() => () => clearTimeout(homeTimer.current), [])

  usePendingConfirm(step, client.start)
  // Not with a link in hand: pairing again with a new link is something the owner asked for.
  useLeaveIfPaired(
    step.kind === 'paste' && !code,
    client.deviceKey,
    () => nav('/', { replace: true }),
    () => markPaired(client as SocketClient),
  )

  const start = async (c: string) => {
    if (!client.ensureDevice)
      return setStep({
        kind: 'error',
        message: "This copy of Talos can't set up a device. Update Talos, then open your setup link again.",
      })
    setStep({ kind: 'running' })
    const mine = ++run.current
    try {
      // what the last person here had goes first; the start after this asks again
      await retryPendingWipe(storage)
      const { words, deviceId, alreadyPinned } = await runEnrollment(c, client as SocketClient)
      if (run.current !== mine) return
      if (alreadyPinned) {
        await markPaired(client as SocketClient)
        if (run.current !== mine) return
        setStep({ kind: 'done' })
        homeTimer.current = setTimeout(() => nav('/', { replace: true }), 1500)
        return void (client as SocketClient).start({ pinned: true })
      }
      setStep({ kind: 'confirm', id: pendingId(c), words, deviceId, deadline: Date.now() + CONFIRM_WAIT_MS })
      void (client as SocketClient).start({ pinned: false })
    } catch (e) {
      if (run.current !== mine) return
      if (e instanceof EnrollError) {
        if (e.kind === 'expired') return setStep({ kind: 'expired', why: e.why })
        if (e.kind === 'cancelled') return setStep({ kind: 'ready' })
        if (e.kind === 'invalid_link') return setStep({ kind: 'paste', error: e.message })
        return setStep({ kind: 'error', message: e.message, why: e.why })
      }
      const { text, why } = failure(e, SETUP_FAILED, [c])
      setStep({ kind: 'error', message: text, why })
    }
  }

  useConnectWord(code, step.kind === 'ready', start)

  // After the device key is registered, wait for the Mac's y/N (device.pinned) with /api/me as a fallback. After
  // CONFIRM_WAIT_MS the screen turns into the timeout state, which says nothing was connected. The listening goes on only because the Mac
  // offers the words a few seconds longer than this page waits: a "y" already on its way still finishes setup, and nothing promises it.
  const deviceId = step.kind === 'confirm' || step.kind === 'timeout' ? step.deviceId : null
  const timedOut = step.kind === 'timeout'
  const deadline = step.kind === 'confirm' ? step.deadline : 0 // absolute, so a reload gives up when the first load would have
  useEffect(() => {
    if (!deviceId) return
    let alive = true
    const finish = async (ok: boolean) => {
      if (!alive) return
      if (!ok) return setStep({ kind: 'denied' })
      await markPaired(client as SocketClient)
      setStep({ kind: 'done' })
      homeTimer.current = setTimeout(() => nav('/', { replace: true }), 1500)
    }
    const off = client.onFrame('device.pinned', (f) => {
      if (f.device_id === deviceId) void finish(f.ok)
    })
    const poll = setInterval(async () => {
      try {
        const me = await http.get<{ device_pinned: boolean; device_id?: string }>('/api/me')
        // Only this page's key counts: a session pinned to another device is not this device paired.
        if (me.device_pinned && me.device_id === deviceId) void finish(true)
      } catch {}
    }, 3000)
    const giveUp = timedOut
      ? undefined
      : setTimeout(() => setStep(toTimeout), Math.min(CONFIRM_WAIT_MS, Math.max(0, deadline - Date.now())))
    return () => {
      alive = false
      off()
      clearInterval(poll)
      if (giveUp) clearTimeout(giveUp)
    }
  }, [deviceId, timedOut, deadline, client, nav])

  const copyLink = async () => {
    const ok = await platform.clipboard.write(location.href)
    setCopied(ok)
    setCopyFailed(!ok)
  }
  const paste = async (text: string | null) => {
    // #937: null means the browser would not let us read the clipboard (we never saw the link), so don't call it invalid.
    if (text === null)
      return setStep({
        kind: 'paste',
        error: "Talos couldn't read the clipboard. Paste the link below.",
      })
    const c = text ? parseSetupLink(text) : null
    if (!c) return setStep({ kind: 'paste', error: 'This setup link is not valid. Paste the complete link.' })
    setCode(c)
    dropOlderLink(parseSetupLink(location.hash), c)
    await start(c)
  }

  switch (step.kind) {
    case 'ios-install':
      return (
        <IphoneInstall hasLink={code !== null} copied={copied} onCopy={() => void copyLink()}>
          {!code && <p className="m-0 text-center text-text-2">First, {PAIR_WAYS}.</p>}
          {copyFailed && (
            <>
              <p role="alert" className="m-0 text-danger">
                Could not copy the link. Press and hold it below, then tap Copy.
              </p>
              <Input
                aria-label="Setup link"
                readOnly
                value={location.href}
                onFocus={(e) => e.currentTarget.select()}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </>
          )}
        </IphoneInstall>
      )
    case 'paste': {
      const pasteClipboard = async () => paste(await platform.clipboard.read())
      const whereFrom = (
        <p className="m-0 text-text-2">
          {macApp
            ? MAC_APP_CONNECT
            : host === 'mac'
              ? macPhoneLink()
              : `Start on your computer: ${PAIR_WAYS}. Copy the link, then paste it here.`}
        </p>
      )
      const typeIt = (
        <form
          className="flex w-full flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void paste(pasted)
          }}
        >
          <label htmlFor="link" className="text-left text-sm text-text-2">
            Or type the link or code
          </label>
          <Input
            id="link"
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          <Button type="submit" variant="outline">
            Continue
          </Button>
        </form>
      )
      const problem = step.error && (
        <p role="alert" className="m-0 text-danger">
          {step.error}
        </p>
      )
      // The Mac app's own window: its agent is on this Mac, so there is one button; a link or code is behind the quiet line.
      if (macApp && canAskNewPairCode())
        return (
          <Card mascot="pleased" title={CONNECT_THIS_MAC}>
            <p className="m-0 text-balance text-text-2">{AGENT_IS_HERE}</p>
            <AskNewCode label={CONNECT_THIS_MAC} />
            {byLink || problem ? (
              <>
                <Button className="w-full" variant="outline" onClick={() => void pasteClipboard()}>
                  Paste setup link
                </Button>
                {typeIt}
                {problem}
              </>
            ) : (
              <button
                type="button"
                onClick={() => setByLink(true)}
                className="inline-flex min-h-11 items-center px-2 text-sm text-text-2 underline"
              >
                {USE_A_LINK}
              </button>
            )}
          </Card>
        )
      // From the iPhone's Home Screen there is one button; the rest comes only when that paste did not work.
      if (ios && !shell)
        return (
          <IphoneConnect onPaste={() => void pasteClipboard()}>
            {problem && (
              <>
                {problem}
                {typeIt}
              </>
            )}
          </IphoneConnect>
        )
      return (
        <Card mascot="pleased" title={`Connect this ${device}`}>
          <ScanButton label="Scan the code on your Mac" />
          {whereFrom}
          <Button className="w-full" onClick={() => void pasteClipboard()}>
            Paste setup link
          </Button>
          {typeIt}
          {problem}
        </Card>
      )
    }
    case 'ready':
      return (
        <Card mascot="pleased" title={`Connect this ${device}`}>
          <p className="m-0 text-text-2">
            {shell
              ? `This setup link signs you in, then your ${computer} asks you to confirm this ${device}.`
              : `This device will offer to save a passkey: it lets you sign in the way you unlock this device, with no new password. Then ${hostWords(host).computer} asks you to confirm this device.`}
          </p>
          <Button className="w-full" onClick={() => code && void start(code)}>
            Continue
          </Button>
        </Card>
      )
    case 'running':
      return (
        <Card mascot="working" title="Setting up…">
          <p role="status" className="m-0 text-text-2">
            Follow the prompt on this device.
          </p>
        </Card>
      )
    case 'confirm':
      return <EnrollConfirm words={step.words} smallWindow={macApp && parseSetupLink(location.hash) !== null} />
    case 'timeout':
      return (
        <EnrollDeadEnd
          kind="timeout"
          words={step.words}
          host={host}
          macApp={macApp}
          onPaste={() => setStep({ kind: 'paste' })}
        />
      )
    case 'done':
      return (
        <Card mascot="beaming" title={`This ${device} is ready`}>
          <p role="status" className="m-0 text-text-2">
            Taking you to {agent}…
          </p>
        </Card>
      )
    case 'denied':
      return <EnrollDeadEnd kind="denied" host={host} macApp={macApp} onPaste={() => setStep({ kind: 'paste' })} />
    case 'expired':
      return (
        <EnrollDeadEnd
          kind="expired"
          why={step.why}
          host={host}
          macApp={macApp}
          onPaste={() => setStep({ kind: 'paste' })}
        />
      )
    case 'error':
      return (
        <Card mascot="worried" title="Something went wrong">
          <FailureNote said={{ text: step.message, why: step.why }} className="m-0 text-text-2" />
          <Button variant="outline" onClick={() => setStep(code ? { kind: 'ready' } : { kind: 'paste' })}>
            Try again
          </Button>
        </Card>
      )
  }
}
