// The cards of the pairing page that more than one screen draws, and the three dead ends (expired, said no, not confirmed in time).
// Each dead end has a way out: Start again in the Mac app (the Mac makes a new code and the page follows it), a new link to paste
// anywhere else, and for an older Mac app the menu item.

import type { Host } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { MAC_APP_CONNECT } from '../../lib/hostWords.ts'
import { useStripRoom } from '../../lib/macInfo.ts'
import { askNewPairCode, canAskNewPairCode } from '../../lib/native/newPairCode.ts'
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

type DeadEnd = { kind: 'timeout'; words: string[] } | { kind: 'denied' } | { kind: 'expired'; why?: string | undefined }

export function EnrollDeadEnd(p: DeadEnd & { host: Host | null; macApp: boolean; onPaste: () => void }) {
  const { macApp } = p
  const canRestart = macApp && canAskNewPairCode()
  // "Start again" says it is asking; if no new code arrives the button comes back. A new code replaces this screen, so it needs no reset.
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    if (!asked) return
    const t = setTimeout(() => setAsked(false), 8000)
    return () => clearTimeout(t)
  }, [asked])
  const restart = (
    <>
      {macApp && !canRestart && <p className="m-0 text-text-2">{MAC_APP_CONNECT}</p>}
      {canRestart &&
        (asked ? (
          <p role="status" className="m-0 text-sm text-text-2">
            Asking for a new code…
          </p>
        ) : (
          <Button
            className="w-full"
            onClick={() => {
              if (askNewPairCode()) setAsked(true)
            }}
          >
            Start again
          </Button>
        ))}
      {!macApp && (
        <Button className="w-full" onClick={p.onPaste}>
          Paste a new link
        </Button>
      )}
    </>
  )
  if (p.kind === 'timeout')
    return (
      <Card mascot="worried" title={macApp ? 'The words were not confirmed in time' : 'Your computer has not answered'}>
        <p className="m-0 text-text-2">
          {macApp ? 'The four words ' : 'Nothing on your computer confirmed the words '}
          <span className="font-mono font-semibold" data-testid="fingerprint">
            {p.words.join(' ')}
          </span>
          {macApp ? ' were not confirmed in time, so nothing was connected.' : ' in time, so nothing was connected.'}{' '}
          The link you scanned is used up.
        </p>
        {macApp ? (
          restart
        ) : (
          <>
            <ol className="m-0 w-full list-decimal pl-6 text-left text-text-2">
              <li>On your computer, start pairing again for a new link.</li>
              <li>
                If your computer is asleep or Talos is not running there, wake it and start Talos, then pair again for a
                new link.
              </li>
            </ol>
            <Button variant="outline" className="w-full" onClick={p.onPaste}>
              Start over with a new link
            </Button>
          </>
        )}
      </Card>
    )
  if (p.kind === 'denied')
    return (
      <Card mascot="worried" title="Your computer said no to this device">
        <p role="alert" className="m-0 text-text-2">
          {canRestart
            ? 'If this was a mistake, start again for a new code.'
            : macApp
              ? 'If this was a mistake, connect this Mac again.'
              : 'If this was a mistake, start pairing again on your computer.'}
        </p>
        {restart}
      </Card>
    )
  return (
    <Card mascot="worried" title="This link expired">
      <p role="alert" className="m-0 text-text-2">
        {canRestart
          ? 'This code ran out. Start again for a new one.'
          : macApp
            ? 'This code ran out.'
            : 'This link expired. Start pairing again on your computer for a fresh one.'}
      </p>
      {p.why && <ShowDetails>{p.why}</ShowDetails>}
      {restart}
    </Card>
  )
}

/**
 * The four words, while the owner compares them. `smallWindow`: the Mac app put this Mac's own code in the address, so its small
 * window asks. A pasted link's words can be on another Mac.
 */
export function EnrollConfirm({ words, smallWindow }: { words: string[]; smallWindow: boolean }) {
  const fingerprint = (
    <p className="m-0 font-mono text-lg font-semibold" data-testid="fingerprint">
      {words.join(' ')}
    </p>
  )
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
    <Card mascot="pleased" title="Check your computer">
      <p className="m-0 text-text-2">Check that your computer shows these four words, and confirm them there:</p>
      {fingerprint}
      <p role="status" className="m-0 text-sm text-text-2">
        Waiting for your computer to confirm this device.
      </p>
    </Card>
  )
}
