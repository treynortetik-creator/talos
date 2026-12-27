// The page a new Mac opens in its own browser (`/new-mac#<id>.<key>`): the owner signs in here, and only then do the connected devices ask.
// It signs nobody in to Talos and shows no words: those to compare with are in Talos on the new Mac and nowhere else.
import { parseNewMacPage } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { useLocation } from 'react-router'
import { Button } from '../../ui/index.ts'
import { Mascot } from '../../ui/Mascot.tsx'
import { type NewMacRef, newMacSignIn, newMacTrouble, OVER, signInForNewMac } from './newMac.ts'

export function NewMacPage() {
  const { hash } = useLocation()
  const ref = parseNewMacPage(hash)
  return (
    <main className="grid min-h-dvh place-items-center bg-bg p-4">
      <div className="flex w-full max-w-[420px] flex-col items-center gap-4 incised rounded-card bg-surface p-7 text-center">
        {ref ? (
          <SignIn key={hash} to={ref} />
        ) : (
          <p className="m-0">This link is not complete. Start again in Talos on your new Mac.</p>
        )}
      </div>
    </main>
  )
}

function SignIn({ to }: { to: NewMacRef }) {
  const [mac, setMac] = useState<string | null>(null)
  const [step, setStep] = useState<'sign-in' | 'busy' | 'waiting'>('sign-in')
  const [error, setError] = useState<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per link (the page is keyed by it)
  useEffect(() => {
    newMacSignIn(to).then(
      (r) => setMac(r.name),
      (e) => setError(newMacTrouble(e)),
    )
  }, [])
  const go = async () => {
    setStep('busy')
    setError(null)
    try {
      await signInForNewMac(to)
      setStep('waiting')
    } catch (e) {
      setError(newMacTrouble(e))
      setStep('sign-in')
    }
  }
  const waiting = step === 'waiting'
  return (
    <>
      <Mascot state={error ? 'worried' : 'pleased'} size={112} name="Talos" decorative />
      <h1 className="m-0 font-display text-2xl font-semibold">
        {waiting ? 'Now say yes on a connected device' : 'Bring your agent to this Mac'}
      </h1>
      {mac && error !== OVER && (
        <p className="m-0 text-text-2">
          {waiting
            ? `Your connected phones and browsers now ask about “${mac}”. Compare the four words they show with Talos on the new Mac. Say yes only if they are the same.`
            : `Sign in only if you started this yourself, in Talos on “${mac}”.`}
        </p>
      )}
      {waiting ? (
        <p className="m-0 text-sm text-text-2">You have ten minutes. Then go back to Talos on this Mac.</p>
      ) : (
        mac &&
        error !== OVER && (
          <Button className="w-full" disabled={step === 'busy'} onClick={() => void go()}>
            Sign in
          </Button>
        )
      )}
      {error && (
        <p role="alert" className="m-0 text-danger">
          {error}
        </p>
      )}
    </>
  )
}
