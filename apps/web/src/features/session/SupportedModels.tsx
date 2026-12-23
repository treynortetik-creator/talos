// Settings -> Your agent -> "Models your Claude supports": what the Claude Code installed on the Mac says it can run, and each model's
// effort levels (`supported_models` in the session's inventory). Only a list: "Models offered" above decides what the picker switches to.
import type { SessionInventoryT } from '@talos-app/protocol'
import { thinkingName } from './modelWords.ts'
import { useSession } from './store.ts'

type Supported = NonNullable<SessionInventoryT['supported_models']>

/** The main agent's list, else any thread's: every session on the Mac runs the same installed Claude Code. */
const listOf = (s: {
  inventory: SessionInventoryT | undefined
  threadInventories: Record<string, SessionInventoryT>
}): Supported | undefined =>
  s.inventory?.supported_models ??
  Object.values(s.threadInventories).find((inv) => inv.supported_models)?.supported_models

export function SupportedModels() {
  const models = useSession(listOf)
  if (!models?.length) return null
  return (
    <div className="flex flex-col gap-2" data-testid="supported-models">
      <h3 className="m-0 text-base font-medium">Models your Claude supports</h3>
      <p className="m-0 text-sm text-text-2">
        From the Claude Code installed on your Mac. Updating Claude Code can add newer models.
      </p>
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
        {models.map((m) => (
          <li key={m.value} className="flex flex-col gap-0.5 py-2">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-sm font-medium">{m.label}</span>
              <span className="min-w-0 break-all font-mono text-xs text-text-2">{m.value}</span>
            </span>
            <span className="text-xs text-text-2">
              {m.efforts.length
                ? `How long it thinks: ${m.efforts.map(thinkingName).join(', ')}`
                : 'No choice of how long it thinks'}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
