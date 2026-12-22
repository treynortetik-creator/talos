// Settings → Agent: Restart agent. It sends one signed `agent.recover` to the Mac, which hands it to the Mac app; the agent
// is not asked and does not need to be working. Putting back the last good setup is NOT here: the Mac cannot tell a
// restore the phone asked for from one the agent asked for, so it is done at the computer (the Mac's menu),
// and a line says where (hostWords.restore).
// With the agent disconnected the Mac's helper takes the restart (presence.restart_helper), and the screen follows it: asked,
// restarting, back. With the Mac itself offline there is no button, only why: nothing sent from here could work.
import { type AgentRecoverActionT, type FrameOf, MAIN_CONTROL_FEATURE, newUlid, ownValue } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { capital, type HostWords, useHostWords } from '../../lib/hostWords.ts'
import { Button } from '../../ui/index.ts'
import { NOT_CONNECTED_LINE, useAgentRestartable, useWriteBlock } from '../settings/offline.ts'
import { connectionRefusal } from '../threads/manage/useThreadPatch.ts'

export const recoverOfflineText = (w: HostWords) =>
  `${capital(w.computer)} is offline. Recovery needs ${w.app} running; try again when it's back.`
const noAnswerText = (w: HostWords) => `${capital(w.computer)} did not answer. Check that it is awake and try again.`
const WAIT_MS = 30_000
/** A restart that has not brought the agent back by then: longer than the two minutes the Mac keeps between restarts. */
const BACK_WAIT_MS = 150_000
/** A connected agent that drops this soon after the Mac took a restart is being restarted; later, it dropped for another reason. */
const DROP_WAIT_MS = 120_000

const BACK_TEXT = 'The agent is back.'

type Outcome = { ok: boolean; text: string }

export function AgentRecover() {
  const block = useWriteBlock()
  const restartable = useAgentRestartable()
  const mainControl = useTalos((s) => s.presence.features?.includes(MAIN_CONTROL_FEATURE))
  const words = useHostWords()
  const client = useTalosClient()
  const [pending, setPending] = useState<AgentRecoverActionT | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  /** The Mac is restarting a disconnected agent: until it is back, or has taken too long. */
  const [restarting, setRestarting] = useState(false)
  const [againSaid, setAgainSaid] = useState(false)
  /** When the Mac took a restart of an agent that was still connected (stuck): its drop is then the restart. */
  const sentAt = useRef<number | null>(null)
  const waiting = useRef<{
    id: string
    action: AgentRecoverActionT
    timer: ReturnType<typeof setTimeout>
    disconnected: boolean
  } | null>(null)
  const done = useRef<(o: Outcome) => void>(() => {})
  done.current = (o) => {
    const w = waiting.current
    if (w) clearTimeout(w.timer)
    waiting.current = null
    setPending(null)
    setOutcome(o)
  }

  // connected again, and not only to say that it is stopped or needs a sign-in
  const back = useTalos(
    (s) =>
      s.connection === 'online' &&
      s.presence.bridge_online &&
      s.presence.main !== 'stopped' &&
      s.presence.main !== 'signin',
  )
  const bridgeUp = useTalos((s) => s.presence.bridge_online)
  useEffect(() => {
    if (bridgeUp || sentAt.current === null) return
    if (Date.now() - sentAt.current < DROP_WAIT_MS) {
      setOutcome(null)
      setRestarting(true)
    }
    sentAt.current = null
  }, [bridgeUp])
  useEffect(() => {
    // it came back by itself while the request was still on its way
    if (back && waiting.current?.disconnected) done.current({ ok: true, text: BACK_TEXT })
  }, [back])
  useEffect(() => {
    if (!restarting) return
    const end = (o: Outcome) => {
      setRestarting(false)
      setAgainSaid(false)
      setOutcome(o)
    }
    if (back) return end({ ok: true, text: BACK_TEXT })
    const slow = `The agent has not come back yet. Open Talos on ${words.computer} to see what it is waiting for, or try again.`
    const t = setTimeout(() => end({ ok: false, text: slow }), BACK_WAIT_MS)
    return () => clearTimeout(t)
  }, [restarting, back, words.computer])

  useEffect(() => {
    const off = client.onFrame('agent.recover.result', (f: FrameOf<'agent.recover.result'>) => {
      const w = waiting.current
      if (w?.id !== f.control_id) return
      if (f.ok && w.disconnected) {
        clearTimeout(w.timer)
        waiting.current = null
        setPending(null)
        setRestarting(true)
      } else {
        if (f.ok && w.action === 'restart') sentAt.current = Date.now()
        done.current({ ok: f.ok, text: f.text })
      }
    })
    return () => {
      off()
      if (waiting.current) clearTimeout(waiting.current.timer)
    }
  }, [client])

  const run = async (action: AgentRecoverActionT) => {
    if (pending) return // never disabled while waiting: a disabled control drops keyboard focus on some phones
    if (restarting) return setAgainSaid(true)
    setOutcome(null)
    const viaHelper = restartable && action === 'restart'
    if (block === 'link' || (block === 'mac' && !viaHelper) || !client.sendOwnerFrame) {
      const text =
        block === 'link'
          ? NOT_CONNECTED_LINE
          : block === 'mac'
            ? recoverOfflineText(words)
            : 'This build cannot send that.'
      setOutcome({ ok: false, text })
      return
    }
    const send = client.sendOwnerFrame.bind(client)
    const control_id = newUlid()
    setPending(action)
    waiting.current = {
      id: control_id,
      action,
      disconnected: viaHelper,
      timer: setTimeout(() => done.current({ ok: false, text: noAnswerText(words) }), WAIT_MS),
    }
    try {
      await send({ type: 'agent.recover', control_id, action })
    } catch (e) {
      const text =
        connectionRefusal(e) ??
        (e instanceof TalosClientError && e.code === 'mac_offline'
          ? recoverOfflineText(words)
          : e instanceof TalosClientError && e.message
            ? e.message
            : `Couldn’t reach ${words.computer}. Nothing was changed.`)
      done.current({ ok: false, text })
    }
  }

  // Mid-task the owner is asked first: a thread the agent is working on. Only the Mac's own status counts; nothing here guesses
  // that a long-running row has gone stale. Idle (or a thread that needs the owner) restarts at once.
  const busy = useTalos((s) => s.threads.some((t) => !t.archived && ownValue(s.statuses, t.id)?.state === 'working'))
  const [asking, setAsking] = useState(false)

  const macAway = block === 'mac' && !restartable
  return (
    <div className="space-y-3" data-testid="agent-recover">
      <p className="m-0 text-sm text-text-2">
        If the agent stops answering, this asks {words.computer} to restart it. It doesn’t go through the agent.
      </p>
      {restartable && block !== 'link' && !restarting ? (
        <p data-testid="agent-recover-disconnected" className="m-0 text-sm text-text-2">
          The agent is disconnected, but {words.computer} is on and can restart it.
        </p>
      ) : null}
      <div className="flex flex-col gap-2">
        {asking && !pending ? (
          <>
            <p role="status" className="m-0 text-sm">
              The agent is working on a task. Restarting now stops it.
            </p>
            <Button
              variant="outline"
              className="min-h-11 w-full"
              onClick={() => {
                setAsking(false)
                void run('restart')
              }}
            >
              Restart now
            </Button>
            <Button variant="ghost" className="min-h-11 w-full" onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </>
        ) : macAway && !pending && !restarting ? null : (
          <Button
            variant="outline"
            className="min-h-11 w-full"
            aria-busy={pending === 'restart' || restarting}
            onClick={() => (busy && !restartable && !pending && !restarting ? setAsking(true) : void run('restart'))}
          >
            Restart agent
          </Button>
        )}
        {mainControl &&
          block !== 'mac' &&
          !restarting &&
          (['stop', 'start'] as const).map((action) => (
            <Button
              key={action}
              variant="outline"
              className="min-h-11 w-full"
              aria-busy={pending === action}
              onClick={() => void run(action)}
            >
              {action === 'stop' ? 'Stop Main' : 'Start Main'}
            </Button>
          ))}
      </div>
      {words.restore ? (
        <p data-testid="agent-recover-restore-note" className="m-0 text-sm text-text-2">
          {words.restore}
        </p>
      ) : null}
      {macAway && !restarting ? (
        <p data-testid="agent-recover-offline" className="m-0 text-sm text-text-2">
          {recoverOfflineText(words)}
        </p>
      ) : null}
      {pending ? (
        <p role="status" className="m-0 text-sm text-text-2">
          Asking {words.computer}…
        </p>
      ) : null}
      {restarting ? (
        <p role="status" className="m-0 text-sm text-text-2">
          {againSaid ? 'A restart is already under way. ' : ''}
          Restarting the agent. This can take a minute or two…
        </p>
      ) : null}
      {outcome ? (
        <p role={outcome.ok ? 'status' : 'alert'} className={outcome.ok ? 'm-0 text-sm' : 'm-0 text-sm text-danger'}>
          {outcome.text}
        </p>
      ) : null}
    </div>
  )
}
