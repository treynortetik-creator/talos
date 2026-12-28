// What an agent's `card` may put on the kill button (issue 1621). A kill ends the card and Main is told "kill"; an agent that
// put the second option of a decision there ("Choose mosslight") lost the owner's pick. So the label must be a short plain
// cancel: it starts with a word that can only mean "do not do this", has no comma, and is at most three words. Verbs that are
// often a choice themselves (Reject, Decline, Deny, Delete, Drop, Discard, Skip) may not START a longer label: "Reject PR" or
// "Deny mosslight" names a thing, and could be one of the options. Bare "Deny", "Decline" and "Reject" are the natural decline
// on an approval card ("Send / Deny") and name nothing, so they stay allowed; the KILL notice Main gets quotes the label either
// way. This is the agent tool's rule only: cards the bridge makes itself ("Keep current", "Not now") never pass through it, and
// the protocol schema stays lenient for them.

/** The first words that can only read as a cancel. The word must end there ("Nope" and "Cancellation" do not count). */
const KILL_START = /^(?:kill|cancel|dismiss|stop|abort|no|don['’]t|do not|not now|not yet)(?![\p{L}\p{N}])/iu

/** A plain decline on its own: allowed as the whole label only, never followed by what is declined. */
const BARE_DECLINE = /^(?:deny|decline|reject)$/iu

/** The plain no to a delete. It has a comma, and names no option. */
const KEEP = /^no, (?:keep|leave) (?:it|them|this|that|everything)$/iu

/** A kill label is a short phrase: three words at most, and nothing that lists or explains (a comma, semicolon, colon). */
const KILL_MAX_WORDS = 3

/** Where a pick between options goes instead: reply choices work in every mode; AskUserQuestion only where the tool prompt is relayed. */
export const PICK_ELSEWHERE_WORDS =
  "A pick between options is not a card: put the options in `reply` `choices` (1 to 4 short answers the app shows as buttons; the tap comes back as the owner's message), or, where you have it, ask with AskUserQuestion."

/** What the owner reads on the button: never "Kill", which an agent told by an older Talos still writes. */
export const plainNo = (label: string): string => label.trim().replace(/^kill\b/iu, 'Cancel')

/** The error text for a kill_label an agent may not use, or null when it is fine. */
export function killLabelProblem(label: unknown): string | null {
  const text = typeof label === 'string' ? label.trim() : ''
  const words = text.split(/\s+/).filter(Boolean).length
  if (BARE_DECLINE.test(text) || KEEP.test(text)) return null
  if (text !== '' && KILL_START.test(text) && !/[,;:]/.test(text) && words <= KILL_MAX_WORDS) return null
  const shown = text === '' ? 'is empty' : `"${text}" is not a plain no`
  return `kill_label ${shown}. The kill button ends the card and tells you "kill", so it must be a bare Deny, Decline or Reject, "No, keep it", or start with No, Not now, Don't, Cancel, Dismiss, Stop or Abort, have no other comma and run to three words at most, e.g. "Cancel order". It can never be one of the owner's options. ${PICK_ELSEWHERE_WORDS}`
}
