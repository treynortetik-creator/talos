// The one line a settings page shows, at its top, while its settings can't be changed because the Mac (or only the agent on
// it) is away: the switches below are dim, and this is the reason.
import { usePlaceWords } from '../../lib/hostWords.ts'
import { useAgentRestartable } from './offline.ts'

export function ReadOnlyLine() {
  const place = usePlaceWords()
  const restartable = useAgentRestartable()
  return (
    <p
      role="status"
      data-testid="settings-read-only"
      className="rounded-card border border-line p-3 text-sm text-text-2"
    >
      {restartable ? 'The agent is disconnected' : place('Your Mac is offline')}, so these settings are read-only until
      it's back.
    </p>
  )
}
