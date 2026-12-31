// "Your agent is stopped · Start" (#1655): the owner's own start, the same signed `agent.recover` Settings sends. A home that
// has main control gets `start` (the supervisor lifts the owner's Stop); any other gets the restart every home has. The Mac's
// answer comes back as `agent.recover.result`: a refusal is shown and the button works again; no answer in 30 s says so.
import { type FrameOf, MAIN_CONTROL_FEATURE, newUlid } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { Button } from '../../ui/index.ts'

const WAIT_MS = 30_000

export function StartAgentButton() {
  const client = useTalosClient()
  const mainControl = useTalos((s) => s.presence.features?.includes(MAIN_CONTROL_FEATURE))
  const [sent, setSent] = useState(false)
  const [refusal, setRefusal] = useState('')
  const waiting = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null)
  const settle = (text: string, ok: boolean) => {
    if (waiting.current) clearTimeout(waiting.current.timer)
    if (ok && waiting.current) {
      // an ok is not the end: a refusal can still follow, and the button comes back if nothing else does
      waiting.current.timer = setTimeout(() => settleRef.current('', false), WAIT_MS)
      return
    }
    waiting.current = null
    if (!ok) {
      setRefusal(text)
      setSent(false)
    }
  }
  const lastId = useRef('')
  const settleRef = useRef(settle)
  settleRef.current = settle

  useEffect(() => {
    const off = client.onFrame('agent.recover.result', (f: FrameOf<'agent.recover.result'>) => {
      if (waiting.current?.id === f.control_id) settleRef.current(f.text, f.ok)
      else if (!f.ok && lastId.current === f.control_id) setRefusal(f.text)
    })
    return () => {
      off()
      if (waiting.current) clearTimeout(waiting.current.timer)
    }
  }, [client])

  const start = async () => {
    if (sent || !client.sendOwnerFrame) return
    setSent(true)
    setRefusal('')
    const control_id = newUlid()
    lastId.current = control_id
    waiting.current = {
      id: control_id,
      timer: setTimeout(
        () => settleRef.current('Your computer did not answer. Check that it is awake and try again.', false),
        WAIT_MS,
      ),
    }
    try {
      await client.sendOwnerFrame({ type: 'agent.recover', control_id, action: mainControl ? 'start' : 'restart' })
    } catch {
      settle('Your computer didn’t answer. Check whether the agent started before trying again.', false) // the button is there to try again
    }
  }
  return (
    <>
      {refusal ? (
        <span role="status" className="mr-2 text-sm">
          {refusal}
        </span>
      ) : null}
      <Button variant="outline" className="px-3" aria-busy={sent} onClick={() => void start()}>
        {sent ? 'Starting…' : 'Start'}
      </Button>
    </>
  )
}
