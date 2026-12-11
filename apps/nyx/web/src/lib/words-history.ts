// The words of History (UI-SPEC section 5, "History.", and the boards PageHistory*, TeamHistory*). Used through W.history in words.ts.
// Above the marker below: the spec's own words. Below it: words that are on no board and not in section 5, the plainest short words, to be checked.
// Every one of them is listed in the report of the slice.
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export const HISTORY_WORDS = {
  title: 'History',
  intro: 'Every version of this page, newest first. Nothing here is ever deleted unless the page is.',
  pageNow: 'The page now',
  nextTo: (date: string): string => `${date} next to the page now`,
  legend: 'Crossed out is only in the old version. Underlined is only in the page now.',
  bring: 'Bring this version back',
  confirmTitle: (date: string): string => `Bring back the ${date} version?`,
  confirmBody: "It becomes the page. Today's version stays in this list.",
  yes: 'Yes, bring it back',
  leave: 'Leave it as it is',
  doneTitle: (date: string): string => `The version from ${date} is back`,
  doneBody: "It's the page now. The one it replaced is still in this list, so you can undo this the same way.",
  openPage: 'Open the page',
  curator: "You're the curator, so you can bring this back yourself. The history will say you did.",
  suggestBack: 'Suggest bringing this back',
  /** "You brought back the Dec 2 version" (spec, Mine). Someone else: their name. */
  broughtBack: (who: string, date: string): string => `${who} brought back the ${date} version`,
  suggestedAndApprovedByYou: 'Suggested and approved by you',
  suggestedApproved: (suggested: string, approved: string): string => `Suggested by ${suggested}, approved by ${approved}`,
  you: 'You',
  /** The reason Suggest starts with. It names the day with its year, and is kept as text: the day's no-break spaces are plain ones. */
  reason: (date: string): string => `Bring back the ${date.replace(/ /g, ' ')} version`,

  // ---- NOT DRAWN from here
  /** The owner's own sentence, for a page whose owner is not a curator (a Company page), in the curator's words. */
  owner: 'You own this page, so you can bring this back yourself. The history will say you did.',
  /** "Next 25 versions": the link to the next part of a long list, in the way of Search's "Next 25 pages". */
  next: (n: number): string => `Next ${plural(n, 'version', 'versions')}`,
  /** Above a part of the list that is not the newest. */
  newest: 'Back to the newest versions',
  /** What the person's Claude did on their own page is told as "Your Claude: [summary]", the summary as the core wrote it. */
  claude: 'Your Claude',
  suggestedAndApproved: (name: string): string => `Suggested and approved by ${name}`,
  lines: (added: number, removed: number): string => [added > 0 ? `${plural(added, 'line', 'lines')} added` : '', removed > 0 ? `${plural(removed, 'line', 'lines')} removed` : ''].filter(Boolean).join(', '),
  /** The version has the same words, title, one line and other names as the page now: nothing to bring back. */
  same: 'This version has the same words as the page now. There is nothing to bring back.',
  /** 409: the page moved while the person was looking. */
  movedBody: (who: string, time: string): string => `${who} saved a new version${time ? ` at ${time}` : ''}. Nothing was brought back. The page now is shown again below.`,
  failedTitle: "That wasn't brought back",
  /** Nothing was sent: the core could not be reached at all. */
  failedBody: "Nyx couldn't be reached. Nothing was changed.",
  /** Nothing was sent: the core answered a read with an error. */
  problemBody: 'Nyx had a problem. Nothing was changed.',
  tryAgain: 'Try again',
  refusedBody: 'Nyx refused it. Nothing changed.',
  maybeTitle: 'That may have been brought back',
  maybeBody: 'Check the list below before you try again.',
  notBrought: 'Nothing was brought back.',
  /** The selected row, for a screen reader. */
  selected: 'Selected',
} as const;
