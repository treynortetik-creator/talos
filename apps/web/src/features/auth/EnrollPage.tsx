// `/enroll#code` (spec 8.2, 5.3). Two halves: passkey, then the device key bound to the code. The code lives in the URL
// fragment only. On iOS outside the Home Screen app the code is NOT consumed: the page offers [Copy setup link].
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import {
  LINUX_CONFIRM_STEP,
  LINUX_PAIR,
  MAC_APP_CONNECT,
  MAC_PHONE_LINK,
  PAIR_WAYS,
  PC_PAIR,
  useHost,
} from '../../lib/hostWords.ts'
import { createHttp } from '../../lib/http.ts'
import { getShell, inShell } from '../../lib/native/shell.ts'
import { getPlatform } from '../../lib/platform.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { Button, Input } from '../../ui/index.ts'
import { markFirstRun } from '../agent-config/firstRun.ts'
import { Card, EnrollDeadEnd } from './EnrollCards.tsx'
import { EnrollError, parseSetupLink, runEnrollment } from './passkeys.ts'
import { useSession } from './session.ts'
import { useLeaveIfPaired } from './stillPaired.ts'

type Step =
  | { kind: 'ios-install' }
  | { kind: 'paste'; error?: string }
  | { kind: 'ready' }
  | { kind: 'running' }
  | { kind: 'confirm'; words: string[]; deviceId: string }
  | { kind: 'timeout'; words: string[]; deviceId: string }
  | { kind: 'denied' }
  | { kind: 'expired' }
  | { kind: 'error'; message: string }
  | { kind: 'done' }

const http = createHttp()

/**
 * How long the page waits for the computer's y/N before it says so (audit D56). One deadline for every screen, and never longer
 * than the Mac app offers the four words for (`PairingSession.defaultPinWait`, 55 s; the page's clock starts a little earlier than
 * the Mac's, so the page is the first to say so). A test holds the two together.
 */
export const CONFIRM_WAIT_MS = 50_000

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
    return parseSetupLink(location.hash) ? { kind: 'ready' } : { kind: 'paste' }
  })

  const run = useRef(0) // which attempt is current: a new code makes an older attempt's answer stale
  const codeNow = useRef(code)
  codeNow.current = code
  const homeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined) // the success screen's redirect Home

  // A new code can arrive while this page is open (the Mac's "Make a new code", or Start again): only the address fragment changes,
  // so the page is not reloaded. Follow it, and drop whatever the old code was doing.
  useEffect(() => {
    const onHash = () => {
      const c = parseSetupLink(location.hash)
      if (!c || c === codeNow.current) return
      run.current++
      clearTimeout(homeTimer.current) // the redirect belongs to the pairing that scheduled it, not to this new link
      setCode(c)
      setPasted('')
      setCopied(false) // the clipboard still holds the previous link
      setCopyFailed(false)
      setStep(ios && !installed ? { kind: 'ios-install' } : { kind: 'ready' })
    }
    addEventListener('hashchange', onHash)
    return () => removeEventListener('hashchange', onHash)
  }, [ios, installed])
  useEffect(() => () => clearTimeout(homeTimer.current), [])

  // Not with a link in hand: pairing again with a new link is something the owner asked for.
  useLeaveIfPaired(step.kind === 'paste' && !code, client.deviceKey, () => nav('/', { replace: true }))

  const start = async (c: string) => {
    if (!client.ensureDevice) return setStep({ kind: 'error', message: 'This build cannot enroll.' })
    setStep({ kind: 'running' })
    const mine = ++run.current
    try {
      const { words, deviceId } = await runEnrollment(c, client as SocketClient)
      if (run.current !== mine) return
      setStep({ kind: 'confirm', words, deviceId })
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
  useEffect(() => {
    if (!deviceId) return
    let alive = true
    const finish = async (ok: boolean) => {
      if (!alive) return
      if (!ok) return setStep({ kind: 'denied' })
      client.setPinned?.(true)
      await useSession.getState().refresh()
      // the agent's first device, never set up: /api/me says so even when the device.pinned frame never reached this page
      if (useSession.getState().me?.first_run) markFirstRun()
      setStep({ kind: 'done' })
      homeTimer.current = setTimeout(() => nav('/', { replace: true }), 1500)
    }
    const off = client.onFrame('device.pinned', (f) => {
      if (f.device_id === deviceId) void finish(f.ok)
    })
    const poll = setInterval(async () => {
      try {
        const me = await http.get<{ device_pinned: boolean }>('/api/me')
        if (me.device_pinned) void finish(true)
      } catch {}
    }, 3000)
    const giveUp = timedOut
      ? undefined
      : setTimeout(() => {
          setStep((s) => (s.kind === 'confirm' ? { kind: 'timeout', words: s.words, deviceId: s.deviceId } : s))
        }, CONFIRM_WAIT_MS)
    return () => {
      alive = false
      off()
      clearInterval(poll)
      if (giveUp) clearTimeout(giveUp)
    }
  }, [deviceId, timedOut, client, nav])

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
          ) : host === 'windows' ? (
            <p className="m-0 text-text-2">{PC_PAIR}</p>
          ) : host === 'linux' ? (
            <p className="m-0 text-text-2">{LINUX_PAIR}</p>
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
