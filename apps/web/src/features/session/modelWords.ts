// The plain names of a model and an effort level. The value sent to the Mac is never changed here, only what is shown.
import {
  modelDisplayName,
  modelUsesCredits,
  type SessionInventoryT,
  type SessionStateT,
  titleCase,
} from '@talos-app/protocol'

export function modelName(value: string, inventory?: SessionInventoryT): string {
  return inventory?.models.find((m) => m.value === value)?.label || modelDisplayName(value)
}

/** The model a session says it runs, for every screen that names it: its own display name, else the plain name of its id. */
export const runningModelName = (state: SessionStateT | undefined, inventory?: SessionInventoryT): string | undefined =>
  state?.model && (state.model.display || modelName(state.model.id, inventory))

// The words for how long it thinks, shortest first: the same in the message box, the Session panel, the settings and the help.
// A session with fewer levels shows fewer of them.
const THINKING_NAMES: Record<string, string> = {
  low: 'Quick',
  medium: 'Normal',
  high: 'Long',
  xhigh: 'Longer',
  max: 'Longest',
  auto: 'Automatic (usual for this model)',
}
export const thinkingName = (level: string): string => THINKING_NAMES[level] ?? titleCase(level)

// What the model lists say under them. The protocol's own wording speaks of turns and credits.
export const REREAD_NOTE =
  'Switching re-reads the whole conversation: the next answer is slower and uses more of your limits.'
export const costNote = (value: string): string | undefined =>
  modelUsesCredits(value) ? 'May cost extra. You are asked to agree at the Mac.' : undefined
