// The cards of the pairing page that more than one screen draws, and the three dead ends (expired, said no, not confirmed in time).
// Each dead end has a way out: Start again in the Mac app (the Mac makes a new code and the page follows it), a new link to paste
// anywhere else, and for an older Mac app the menu item.

import type { Host } from '@talos-app/protocol'
import { Fragment, useEffect, useState } from 'react'
import { MAC_APP_CONNECT } from '../../lib/hostWords.ts'
import { alreadyOpen, macPlugin, useStripRoom } from '../../lib/macInfo.ts'
import { askNewPairCode, canAskNewPairCode } from '../../lib/native/newPairCode.ts'
import { isNativeShell } from '../../lib/native.ts'
import { cn } from '../../ui/cn.ts'
import { Button } from '../../ui/index.ts'
import { Mascot, type MascotState } from '../../ui/Mascot.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'

export function Card({ mascot, title, children }: { mascot: MascotState; title: string; children?: React.ReactNode }) {
  const stripRoom = useStripRoom()
  return (
    <main className={cn('grid min-h-dvh place-items-center bg-bg p-4', stripRoom)}>
      <div className="flex w-full max-w-[420px] flex-col items-center gap-4 incised rounded-card bg-surface p-7 text-center">
        <Mascot state={mascot} size={112} decorative />
        <h1 className="m-0 font-display text-2xl font-semibold">{title}</h1>
        {children}
      </div>
    </main>
  )
}

/** The iPhone app pairs with a Mac only. It runs on an iPad too, which does not say iPhone. In a browser neither is known. */
export const pairNames = () =>
  isNativeShell()
    ? { computer: 'Mac', device: /iPhone/.test(navigator.userAgent) ? 'iPhone' : 'device' }
    : { computer: 'computer', device: 'device' }

/** The iPhone app's own scanner. Nothing where there is none: a browser, the Mac app, an older app build. */
export function ScanButton({ label }: { label: string }) {
  const [failed, setFailed] = useState(false)
  const open = macPlugin()?.openAddRelay
  if (typeof open !== 'function') return null
  const tap = async () => {
    setFailed(false)
    try {
      await open()
    } catch (e) {
      setFailed(!alreadyOpen(e))
    }
  }
  return (
    <>
      <Button className="w-full" onClick={() => void tap()}>
        {label}
      </Button>
      {failed && (
        <p role="alert" className="m-0 text-sm text-danger">
          Couldn't open the scanner. Try again.
        </p>
      )}
    </>
  )
}

/** Asks the Mac app for a new code. It says it is asking; if none arrives the button comes back. A new code replaces the screen, so it needs no reset. */
export function AskNewCode({ label }: { label: string }) {
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    if (!asked) return
    const t = setTimeout(() => setAsked(false), 8000)
    return () => clearTimeout(t)
  }, [asked])
  if (asked)
    return (
      <p role="status" className="m-0 text-sm text-text-2">
        Asking for a new code…
      </p>
    )
  return (
    <Button
      className="w-full"
      onClick={() => {
        if (askNewPairCode()) setAsked(true)
      }}
    >
      {label}
    </Button>
  )
}

type DeadEnd = { kind: 'timeout'; words: string[] } | { kind: 'denied' } | { kind: 'expired'; why?: string | undefined }

export function EnrollDeadEnd(p: DeadEnd & { host: Host | null; macApp: boolean; onPaste: () => void }) {
  const { macApp } = p
  const canRestart = macApp && canAskNewPairCode()
  const canScan = typeof macPlugin()?.openAddRelay === 'function'
  const { computer, device } = pairNames()
  const restart = (
    <>
      {macApp && !canRestart && <p className="m-0 text-text-2">{MAC_APP_CONNECT}</p>}
      {canRestart && <AskNewCode label="Start again" />}
      {!macApp &&
        (canScan ? (
          <ScanButton label="Scan again" />
        ) : (
          <Button className="w-full" onClick={p.onPaste}>
            Paste a new link
          </Button>
        ))}
    </>
  )
  if (p.kind === 'timeout')
    return (
      <Card
        mascot="worried"
        title={macApp ? 'The words were not confirmed in time' : `Your ${computer} has not answered`}
      >
        <p className="m-0 text-text-2">
          {macApp ? 'The four words ' : `Nothing on your ${computer} confirmed the words `}
          <span className="font-mono font-semibold" data-testid="fingerprint">
            {p.words.join(' ')}
          </span>
          {macApp ? ' were not confirmed in time, so nothing was connected.' : ' in time, so nothing was connected.'}{' '}
          The {canScan ? 'code' : 'link'} you scanned is used up.
        </p>
        {macApp ? (
          restart
        ) : (
          <>
            <ol className="m-0 w-full list-decimal pl-6 text-left text-text-2">
              <li>
                On your {computer}, make a new {canScan ? 'code' : 'setup link'}.
              </li>
              <li>
                If your {computer} is asleep or Talos is not running there, wake it and start Talos, then make a new{' '}
                {canScan ? 'code' : 'setup link'}.
              </li>
            </ol>
            {canScan ? (
              <ScanButton label="Scan again" />
            ) : (
              <Button variant="outline" className="w-full" onClick={p.onPaste}>
                Start over with a new link
              </Button>
            )}
          </>
        )}
      </Card>
    )
  if (p.kind === 'denied')
    return (
      <Card mascot="worried" title={`Your ${computer} said no to this ${device}`}>
        <p role="alert" className="m-0 text-text-2">
          {canRestart
            ? 'If this was a mistake, start again for a new code.'
            : macApp
              ? 'If this was a mistake, connect this Mac again.'
              : canScan
                ? `If this was a mistake, make a new code on your ${computer}.`
                : `If this was a mistake, make a new setup link on your ${computer}.`}
        </p>
        {restart}
      </Card>
    )
  return (
    <Card mascot="worried" title={canScan ? 'This code ran out' : 'This link expired'}>
      <p role="alert" className="m-0 text-text-2">
        {canRestart
          ? 'This code ran out. Start again for a new one.'
          : macApp
            ? 'This code ran out.'
            : canScan
              ? 'Scan the new code on your Mac. If there is none, press Connect a phone there again.'
              : 'This link expired. Make a new setup link on your computer.'}
      </p>
      {p.why && <ShowDetails>{p.why}</ShowDetails>}
      {restart}
    </Card>
  )
}

/** The four words as the Mac's small window shows them: four boxes in one row, or two by two where the card is narrow. */
function FourWords({ words }: { words: string[] }) {
  return (
    <p
      className="m-0 grid grid-cols-2 gap-1.5 self-stretch min-[480px]:-mx-3 min-[480px]:grid-cols-4"
      data-testid="fingerprint"
    >
      {words.map((w, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a word can come twice, and the four never change places
        <Fragment key={i}>
          {i > 0 && ' '}
          <span className="rounded-button bg-surface-2 py-2 text-sm font-semibold">{w}</span>
        </Fragment>
      ))}
    </p>
  )
}

/**
 * The four words, while the owner compares them. `smallWindow`: the Mac app put this Mac's own code in the address, so its small
 * window asks. A pasted link's words can be on another Mac.
 */
export function EnrollConfirm({ words, smallWindow }: { words: string[]; smallWindow: boolean }) {
  const { computer, device } = pairNames()
  const fingerprint = <FourWords words={words} />
  if (smallWindow)
    return (
      <Card mascot="pleased" title="Do the words match?">
        <p role="status" className="m-0 text-text-2">
          The small Talos window shows four words. The same as these? Press "The words match" there. If not, press "They
          don't match".
        </p>
        {fingerprint}
      </Card>
    )
  return (
    <Card mascot="pleased" title={`Check your ${computer}`}>
      <p className="m-0 text-text-2">Check that your {computer} shows these four words, and confirm them there:</p>
      {fingerprint}
      <p role="status" className="m-0 text-sm text-text-2">
        Waiting for your {computer} to confirm this {device}.
      </p>
    </Card>
  )
}
