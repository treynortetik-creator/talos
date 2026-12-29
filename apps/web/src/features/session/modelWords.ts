// The plain names of a model and an effort level. The value sent to the Mac is never changed here, only what is shown.
import { modelUsesCredits, type SessionInventoryT, type SessionStateT } from '@talos-app/protocol'
import { titleCase } from './logic.ts'

/** `opus` is "Opus", `opus[1m]` "Opus (1M)", `claude-sonnet-5-5-20260901` "Sonnet 5.5"; a name of another shape stays as it is. */
export function modelName(value: string, inventory?: SessionInventoryT): string {
  const listed = inventory?.models.find((m) => m.value === value)?.label
  if (listed) return listed
  const [, base = value, size] = /^([^[\]]+)(?:\[([^\]]+)\])?$/.exec(value) ?? []
  const id = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(base)
  const name = id ? `${titleCase(id[1] as string)} ${id[2]}${id[3] ? `.${id[3]}` : ''}` : base
  const words = id || base.startsWith('claude-') ? name : titleCase(name)
  return size ? `${words} (${size.toUpperCase()})` : words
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
