// Settings → Agent: Restart agent. It sends one signed `agent.recover` to the Mac, which hands it to the Mac app; the agent
// is not asked and does not need to be working. Putting back the last good setup is NOT here: the Mac cannot tell a
// restore the phone asked for from one the agent asked for, so it is done at the computer (the Mac's menu),
// and a line says where (hostWords.restore).
// With the agent disconnected the Mac's helper takes the restart (presence.restart_helper), and the screen follows it: asked,
// restarting, back. With the Mac itself offline there is no button, only why: nothing sent from here could work.
import { type AgentRecoverActionT, MAIN_CONTROL_FEATURE, ownValue } from '@talos-app/protocol'
import { useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useHostWords } from '../../lib/hostWords.ts'
import { Button } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { NOT_CONNECTED_LINE, useAgentRestartable, useWriteBlock } from '../settings/offline.ts'
import { macSettingsHere } from '../settings/thismac/available.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { recoverOfflineText, useAgentRestart } from './agentRestart.ts'

export function AgentRecover() {
  const block = useWriteBlock()
  const restartable = useAgentRestartable()
  const mainControl = useTalos((s) => s.presence.features?.includes(MAIN_CONTROL_FEATURE))
  const words = useHostWords()
  const agent = useAgentName()
  // the one restart of this client: a restart begun in the banner, on Home or in Health shows here too
  const { pending, restarting, againSaid, outcome, run: ask } = useAgentRestart()
  const run = (action: AgentRecoverActionT) =>
    ask({ action, block, viaHelper: restartable && action === 'restart', words, offlineLine: NOT_CONNECTED_LINE })

  // Mid-task the owner is asked first: a thread the agent is working on. Only the Mac's own status counts; nothing here guesses
  // that a long-running row has gone stale. Idle (or a thread that needs the owner) restarts at once.
  const busy = useTalos((s) => s.threads.some((t) => !t.archived && ownValue(s.statuses, t.id)?.state === 'working'))
  const [asking, setAsking] = useState(false)

  const macAway = block === 'mac' && !restartable
  // the Mac app's window has these in This Mac, where the app draws them: here only the way there
  const onThisMac = macSettingsHere()
  return (
    <div className="space-y-3" data-testid="agent-recover">
      <p className="text-sm text-text-2">
        {onThisMac
          ? 'If the agent stops answering, restart it in This Mac.'
          : `If the agent stops answering, this asks ${words.computer} to restart it. It doesn’t go through the agent.`}
      </p>
      {restartable && block !== 'link' && !restarting ? (
        <p data-testid="agent-recover-disconnected" className="m-0 text-sm text-text-2">
          The agent is disconnected, but {words.computer} is on and can restart it.
        </p>
      ) : null}
      <div className="flex flex-col gap-2">
        {onThisMac ? (
          <Link
            id="agent-restart"
            to="/settings/this-mac?section=mac-agent"
            className="inline-flex min-h-11 items-center font-medium text-accent-text underline"
          >
            Restart, stop or start it in This Mac, Agent
          </Link>
        ) : asking && !pending ? (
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
            id="agent-restart"
            variant="outline"
            className="min-h-11 w-full"
            aria-busy={pending === 'restart' || restarting}
            onClick={() => (busy && !restartable && !pending && !restarting ? setAsking(true) : void run('restart'))}
          >
            Restart agent
          </Button>
        )}
        {!onThisMac &&
          mainControl &&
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
              {action === 'stop' ? 'Stop' : 'Start'} {agent}
            </Button>
          ))}
      </div>
      {words.restore ? (
        <p data-testid="agent-recover-restore-note" className="text-sm text-text-2">
          {words.restore}
        </p>
      ) : null}
      {macAway && !restarting ? (
        <p data-testid="agent-recover-offline" className="text-sm text-text-2">
          {recoverOfflineText(words)}
        </p>
      ) : null}
      {pending ? (
        <p role="status" className="text-sm text-text-2">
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
