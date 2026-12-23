import { Mascot } from '../../ui/Mascot.tsx'
import { PotteryFrieze } from '../../ui/Meander.tsx'

/** What a thread without messages shows. */
export function EmptyThread({ agent, macOnline }: { agent: string; macOnline: boolean }) {
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-16 text-center">
      <Mascot state={macOnline ? 'pleased' : 'worried'} size={120} name={agent} />
      <PotteryFrieze />
      <p className="m-0 max-w-[30ch] text-text-2">No messages yet. Say hi.</p>
      <p data-testid="thread-empty-explainer" className="m-0 max-w-[40ch] text-sm text-text-2">
        A thread is one topic. Messages here stay here, so {agent} can answer and file updates by subject. To rename or
        archive it, or set its notifications, tap the three dots at the top.
      </p>
    </div>
  )
}
