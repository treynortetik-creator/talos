// `/enroll#code` (spec 8.2, 5.3). Two halves: passkey, then the device key bound to the code. The code lives in the URL
// fragment only, and a pasted one only in this page's memory (#2209). On iOS outside the Home Screen app the code is NOT
// consumed: the page offers [Copy setup link].
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { MAC_APP_CONNECT, MAC_PHONE_LINK, PAIR_WAYS, useHost } from '../../lib/hostWords.ts'
import { createHttp } from '../../lib/http.ts'
import { getShell, inShell } from '../../lib/native/shell.ts'
import { getPlatform } from '../../lib/platform.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { Button, Input } from '../../ui/index.ts'
import { markFirstRun } from '../agent-config/firstRun.ts'
import { Card, EnrollDeadEnd } from './EnrollCards.tsx'
import { EnrollError, parseSetupLink, runEnrollment } from './passkeys.ts'
import { CONFIRM_WAIT_MS, dropOlderLink, pendingId, readPending, usePendingConfirm } from './pendingConfirm.ts'
import { useSession } from './session.ts'
import { useLeaveIfPaired } from './stillPaired.ts'

type Step =
  | { kind: 'ios-install' }
  | { kind: 'paste'; error?: string }
  | { kind: 'ready' }
  | { kind: 'running' }
  | { kind: 'confirm'; id: string; words: string[]; deviceId: string; deadline: number }
  | { kind: 'timeout'; id: string; words: string[]; deviceId: string }
  | { kind: 'denied' }
  | { kind: 'expired' }
  | { kind: 'error'; message: string }
  | { kind: 'done' }

const http = createHttp()

const toTimeout = (s: Step): Step =>
  s.kind === 'confirm' ? { kind: 'timeout', id: s.id, words: s.words, deviceId: s.deviceId } : s

export { CONFIRM_WAIT_MS }

/** This device is pinned: open the queue, refresh /api/me, and note the agent's first device (even when the pinned frame never came). */
async function markPaired(client: SocketClient) {
  client.setPinned?.(true)
  await useSession.getState().refresh()
  if (useSession.getState().me?.first_run) markFirstRun()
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

export function EnrollPage() {
  const nav = useNavigate()
  const client = useTalosClient() as Partial<SocketClient> & ReturnType<typeof useTalosClient>
  const agent = useTalos((s) => s.config?.agent.name) ?? 'Talos'
  const host = useHost()
  const platform = getPlatform()
  const ios = platform.isIos()
  const installed = platform.installState() === 'installed'
  const shell = inShell()
  const macApp = getShell() !== null
  const [code, setCode] = useState<string | null>(() => parseSetupLink(location.hash))
  const [pasted, setPasted] = useState('')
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
    () => markPaired(client as SocketClient), // #2209: the pairing that finished may be this agent's first
  )

  const start = async (c: string) => {
    if (!client.ensureDevice) return setStep({ kind: 'error', message: 'This build cannot enroll.' })
    setStep({ kind: 'running' })
    const mine = ++run.current
    try {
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
        if (e.kind === 'expired') return setStep({ kind: 'expired' })
        if (e.kind === 'cancelled') return setStep({ kind: 'ready' })
        if (e.kind === 'invalid_link') return setStep({ kind: 'paste', error: e.message })
        return setStep({ kind: 'error', message: e.message })
      }
      setStep({ kind: 'error', message: 'Setup failed.' })
    }
  }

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
        error: "Your browser wouldn't let Talos read the clipboard. Paste the setup link into the field below instead.",
      })
    const c = text ? parseSetupLink(text) : null
    if (!c) return setStep({ kind: 'paste', error: "That doesn't look like a setup link." })
    setCode(c)
    dropOlderLink(parseSetupLink(location.hash), c)
    await start(c)
  }

  switch (step.kind) {
    case 'ios-install':
      return (
        <Card mascot="pleased" title={`Add ${agent} to your Home Screen first`}>
          <p className="m-0 text-text-2">
            {code
              ? 'A Home Screen app keeps its own passkey and device key, so set it up there. Your setup link has not been used yet.'
              : 'A Home Screen app keeps its own passkey and device key, so set it up there.'}
          </p>
          <ol className="m-0 w-full list-decimal pl-6 text-left">
            {/* #851: the Copy step only when there is a link to copy (its button below shows only then) */}
            {code &&
              (copyFailed ? (
                <li>Press and hold the link below, then tap Copy.</li>
              ) : (
                <li>Tap Copy setup link below.</li>
              ))}
            <li>
              Tap the Share button in Safari, then <strong>Add to Home Screen</strong>.
            </li>
            {code ? (
              <li>Open {agent} from your Home Screen and tap Paste setup link.</li>
            ) : (
              <li>
                Open {agent} from your Home Screen. Start pairing on your computer, copy the setup link it gives you,
                then tap Paste setup link.
              </li>
            )}
          </ol>
          {code && (
            <Button onClick={() => void copyLink()} className="w-full">
              {copied ? 'Copied' : 'Copy setup link'}
            </Button>
          )}
          {copyFailed && (
            <>
              <p role="alert" className="m-0 text-danger">
                Could not copy the link. This browser would not let {agent} copy it.
              </p>
              <label htmlFor="setup-link" className="text-left text-sm text-text-2">
                Setup link
              </label>
              <Input
                id="setup-link"
                readOnly
                value={location.href}
                onFocus={(e) => e.currentTarget.select()}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </>
          )}
        </Card>
      )
    case 'paste':
      return (
        <Card mascot="pleased" title={`Set up ${agent} on this device`}>
          {macApp ? (
            <p className="m-0 text-text-2">{MAC_APP_CONNECT}</p>
          ) : host === 'mac' ? (
            <p className="m-0 text-text-2">{MAC_PHONE_LINK}</p>
          ) : (
            <p className="m-0 text-text-2">
              Start pairing on your computer: {PAIR_WAYS}. Copy the link it gives you, then paste it here.
            </p>
          )}
          <Button className="w-full" onClick={async () => paste(await platform.clipboard.read())}>
            Paste setup link
          </Button>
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
          {step.error && (
            <p role="alert" className="m-0 text-danger">
              {step.error}
            </p>
          )}
        </Card>
      )
    case 'ready':
      return (
        <Card mascot="pleased" title={`Set up ${agent} on this device`}>
          <p className="m-0 text-text-2">
            {shell
              ? 'This setup link signs you in, then your computer asks you to confirm this device.'
              : 'You will create a passkey, then your computer asks you to confirm this device.'}
          </p>
          <Button className="w-full" onClick={() => code && void start(code)}>
            {shell ? 'Continue' : ios ? 'Continue with Face ID' : 'Continue with passkey'}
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
      return (
        <Card mascot="pleased" title="Check your computer">
          <p className="m-0 text-text-2">Check that your computer shows these four words, and confirm them there:</p>
          <p className="m-0 font-mono text-lg font-semibold" data-testid="fingerprint">
            {step.words.join(' ')}
          </p>
          <p role="status" className="m-0 text-sm text-text-2">
            Waiting for your computer to confirm this device.
          </p>
        </Card>
      )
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
        <Card mascot="beaming" title="This device is ready">
          <p role="status" className="m-0 text-text-2">
            Taking you to {agent}…
          </p>
        </Card>
      )
    case 'denied':
      return <EnrollDeadEnd kind="denied" host={host} macApp={macApp} onPaste={() => setStep({ kind: 'paste' })} />
    case 'expired':
      return <EnrollDeadEnd kind="expired" host={host} macApp={macApp} onPaste={() => setStep({ kind: 'paste' })} />
    case 'error':
      return (
        <Card mascot="worried" title="Something went wrong">
          <p role="alert" className="m-0 text-text-2">
            {step.message}
          </p>
          <Button variant="outline" onClick={() => setStep(code ? { kind: 'ready' } : { kind: 'paste' })}>
            Try again
          </Button>
        </Card>
      )
  }
}
