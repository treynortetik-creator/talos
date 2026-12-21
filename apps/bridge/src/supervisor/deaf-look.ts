// What a read of the pane is worth to the deaf-thread alarm (the Mac's DeafWatch.look), for the tmux host and the lifecycle's clock.

import { keyRefusal } from './key-guard.ts'
import { draftPresent } from './screen.ts'

/** The guard's reasons that mean "this screen is not Claude's input box". Not the owner's draft, a prompt, the usage limit or a failed read. */
export const DEAF_WHYS: ReadonlySet<string> = new Set(['row_under_box', 'no_input_box', 'box_not_at_column_0'])

export const isDeaf = (why: string | null | undefined): boolean => why != null && DEAF_WHYS.has(why)

/** What one read of the pane is worth: a screen the guard would allow (or a box with the owner's text), one it refuses for its own sake, or no evidence. */
export type DeafLook = 'clear' | 'deaf' | 'none'

/** The look at `escaped` (the pane's coloured rows; null: unread), by the guard's verdict for an empty-box press (nothing is sent), and its code. */
export function deafRead(escaped: string[] | null): { look: DeafLook; why: string | null } {
  const why = keyRefusal(escaped, { type: 'box', holds: 'empty' })?.why
  if (why === undefined || why === 'box_not_empty') return { look: 'clear', why: null }
  if (!isDeaf(why)) return { look: 'none', why }
  // text in the box under a strange row: whose it is cannot be said, so it says nothing (the draft hold's to say)
  if (why === 'row_under_box' && escaped && draftPresent(escaped) === true) return { look: 'none', why }
  return { look: 'deaf', why }
}

export const deafLookOf = (escaped: string[] | null): DeafLook => deafRead(escaped).look
