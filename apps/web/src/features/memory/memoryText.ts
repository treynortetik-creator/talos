// Every word on the Memory screen, in one place. Plain words: the owner reads these on a phone.
import type { MemoryNoteGroup } from '@talos-app/protocol'

export const MEMORY_TEXT = {
  title: 'Memory',
  count: (n: number, where: string) => `${n.toLocaleString()} ${n === 1 ? 'note' : 'notes'}, kept on ${where}`,
  search: 'Search your notes',
  list: 'List',
  graph: 'Graph',
  view: 'Show as',
  group: { people: 'People', projects: 'Projects', decisions: 'Decisions', days: 'Days', other: 'Other' } as Record<
    MemoryNoteGroup,
    string
  >,
  back: 'Back',
  loading: 'Loading…',
  linked: 'Linked notes',
  showAll: (n: number) => `Show all ${n.toLocaleString()}`,
  links: (n: number) => (n === 1 ? '1 link' : `${n} links`),
  open: 'Open note',
  whole: 'Show all',
  pick: 'Pick a note to read it.',
  graphLabel: 'Your notes as dots, with lines between linked notes. The list shows the same notes.',
  emptyTitle: 'No notes yet',
  empty: (agent: string) => `${agent} writes down what matters as you talk. You find it here.`,
  tell: (agent: string) => `Tell ${agent} about yourself`,
  none: 'No notes match.',
  reading: 'Still reading your notes. Some may be missing.',
  off: 'Memory is off.',
  turnOn: 'Choose folders in Settings',
  update: 'Update Talos on your Mac to see your notes here.',
  gone: 'This note is not there any more.',
  busy: 'Too many requests. Wait a moment.',
  failed: "Your notes couldn't be loaded.",
  again: 'Try again',
  changedNow: 'This note changed while you were reading it.',
  reload: 'Show the new one',
  start: 'Only the start of this note is shown. It is very long.',
  more: 'Show more',
  ask: 'Ask about this note',
  askWhere: 'Which thread?',
  askHint: 'The note goes into its message box. You write your question there.',
  close: 'Close',
  nyx: 'Nyx',
} as const

/** Why a request failed, for a person. `offline` is the host's own sentence ("Your Mac is offline."). */
export function errorWords(code: string | undefined, offline: string): string {
  if (code === 'mac_offline') return offline
  if (code === 'memory_off') return MEMORY_TEXT.off
  if (code === 'memory_not_found') return MEMORY_TEXT.gone
  if (code === 'rate_limited') return MEMORY_TEXT.busy
  return MEMORY_TEXT.failed
}
