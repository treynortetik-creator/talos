// Settings → Agent: Set up my agent. One tap starts or resumes the setup interview in the agent's own chat and opens it.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { failure, type Said } from '../../lib/failure.ts'
import { type HostWords, useHostWords } from '../../lib/hostWords.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button } from '../../ui/index.ts'
import { NOT_CONNECTED_LINE, useWriteBlock } from '../settings/offline.ts'
import { startSetup } from './setupChat.ts'

/** The Setup button with the agent's computer unreachable: "Your Mac is offline." and the rest. */
export const setupOfflineText = (w: HostWords) =>
  `${w.offline} Setup needs your agent running; try again when it's back.`

/** Starts or resumes the setup interview and opens its thread; `error` says why it could not. Settings and Memory's first day use it. */
export function useStartSetup() {
  const block = useWriteBlock()
  const client = useTalosClient()
  const navigate = useNavigate()
  const words = useHostWords()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Said | null>(null)

  const start = async () => {
    if (busy) return // not disabled: a disabled control drops keyboard focus on some phones
    setError(null)
    if (block !== null) {
      setError(block === 'link' ? NOT_CONNECTED_LINE : setupOfflineText(words))
      return
    }
    setBusy(true)
    try {
      navigate(`/t/${await startSetup(client)}`)
    } catch (e) {
      setError(
        e instanceof TalosClientError && e.code === 'mac_offline'
          ? setupOfflineText(words)
          : failure(e, "Setup didn't start. Try again."),
      )
    } finally {
      setBusy(false)
    }
  }

  return { start, busy, error }
}

export function SetupAgent() {
  const { start, busy, error } = useStartSetup()
  return (
    <div className="space-y-2">
      <p className="text-sm text-text-2">
        Optional. Your agent already works. It asks a few short questions in your chat, and you can stop at any of them.
        Tap again later to pick up where you left off.
      </p>
      <Button onClick={start} aria-busy={busy} id="set-up-my-agent" data-testid="set-up-my-agent">
        Set up my agent
      </Button>
      {error ? <FailureNote said={error} className="m-0 text-sm text-danger" /> : null}
    </div>
  )
}
