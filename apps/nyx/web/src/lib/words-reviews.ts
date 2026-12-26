// The words of Suggest a change, the suggestion's own page, Reviews and one review (the boards
// Suggest*, SuggestMember*, SuggestSent*, SuggestApproved*, Reviews*, ReviewOpen*, ReviewAsk*, ReviewReject*, ReviewOwn*, ReviewOwnDone*, ReviewDecided*,
// ReviewBeaten*). Used through W.suggest, W.suggestion, W.board and W.review in words.ts. The API has no pronoun field, so wherever the spec says
// [Pronoun] or [their] the person's name is used. Words marked NOT DRAWN are on no board and not in section 5: the plainest short words, to be checked.
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const join = (names: string[]): string => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

export const SUGGEST_WORDS = {
  title: 'Suggest a change',
  sub: 'The page stays as it is until its owner or a curator approves the change.',
  now: 'The page now',
  version: (date: string): string => `Version of ${date}`,
  with: 'With your change',
  keepEditing: 'Keep editing the words',
  why: 'Why change it?',
  from: 'Where does this come from?',
  fromHint: 'A page, a message, a meeting or a file. Whoever decides sees this with your change.',
  next: 'What happens next',
  /** The curator's version. */
  curator: (team: string): string => `You're the curator for ${team}, so you can decide this yourself.`,
  /** The owner's version (NOT DRAWN, worded in the spec). */
  owner: 'You own this page, so you can decide this yourself.',
  approveBold: 'Approve it now.',
  approveCurator: (owner: string): string => ` It's live right away. The history says you suggested it and you approved it. ${owner} owns the page and gets no message about it.`,
  approveOwner: " It's live right away. The history says you suggested it and you approved it.",
  sendBold: (owner: string): string => `Or send it to ${owner}.`,
  sendBody: (): string => ' They can approve it, ask you a question, or reject it with a reason. The answer shows up on your Mine page.',
  /** Everyone else: the owner, and the curators when there are others. [their] is the owner's name. */
  memberOne: (owner: string, curators: string[]): string =>
    `${owner}, who owns the page, sees it on their Mine page today.${curators.length === 0 ? '' : curators.length === 1 ? ` So does the curator, ${curators[0]}.` : ` So do the curators, ${join(curators)}.`}${curators.length === 0 ? '' : curators.length === 1 ? ' Either of them can decide.' : ' Any of them can decide.'}`,
  memberTwo: 'They can approve it, ask you a question, or reject it with a reason.',
  memberThree: 'The answer shows up on your Mine page, under Your suggestions.',
  approveNow: 'Approve it now',
  sendTo: (owner: string): string => `Send to ${owner}`,
  send: 'Send the suggestion',
  later: 'Finish later',
  throwAway: 'Throw it away',
  /** NOT DRAWN: said when the words are the page's own. */
  noChange: 'Change the words of the page first.',
  /** NOT DRAWN: the page was saved again after the person began; a button that keeps their words and moves them on to the new version. */
  rebase: 'Keep my words on the new version',
  /** NOT DRAWN: the missing-things note, like the new page's. */
  missingBody: 'A suggestion needs a source and its date before it can be sent.',
  errors: {
    reason: { required: 'Add why you are changing it.', too_long: 'Use at most 2,000 characters.', bad_format: 'Check the reason.' },
    sourceText: { required: 'Add where this comes from.', too_long: 'Use at most 500 characters.', bad_format: 'Check where this comes from.' },
    sourceDate: { required: 'Add the date of the source.', too_long: 'Check the date of the source.', bad_format: 'Check the date of the source.' },
    sourceLink: { required: 'Check the link.', too_long: 'Use at most 2,000 characters.', bad_format: 'Use a web address that starts with https://' },
    reviewBy: { required: 'Check the date.', too_long: 'Check the date.', bad_format: 'Check the date.' },
    body: { required: 'Add the words of the page.', too_long: 'Use at most 200,000 characters.', bad_format: 'Check the words of the page.' },
    other: 'Check the fields and try again.',
  },
  /** NOT DRAWN: the person asked is not someone who can decide here (the core's reviewer rule). */
  nobodyDecides: 'Nobody can decide on this page yet. Ask to be made a curator.',
  failedTitle: "That didn't send",
  failedBody: "Nyx couldn't be reached. Your words are still in the boxes below, and nothing was lost.",
  tryAgain: 'Try sending again',
  refused: 'Nyx refused it. Nothing was sent.',
  maybeTitle: 'That may have been sent',
  maybeBody: (): { before: string; link: string; after: string } => ({ before: 'Check ', link: 'Mine', after: ', under Your suggestions, before you send it again.' }),
  goneTitle: "That page isn't there any more",
  goneBody: 'Your words are still below.',
  /** NOT DRAWN: the page was saved again while the person wrote. Their words and the page as it is now stay side by side. */
  movedTitle: 'The page changed while you wrote',
  movedBody: (who: string, time: string): string => `${who} saved a new version at ${time}. Nothing you wrote is lost. The left side shows the page as it is now. Send again when it still says what you mean.`,
  notSent: 'Not sent yet. Your draft is kept on this device as you type.',
} as const;

export const SUGGESTION_WORDS = {
  sentTitle: (owner: string | null): string => (owner ? `Sent to ${owner}` : 'Sent'),
  /** `when` is "Today at 9:14 AM" or "Dec 8 at 9:14 AM". */
  sentLine: (when: string, old: string | null, who: string): string => {
    return old ? `${when}. The page still says "${old}" until ${who} or a curator approves it.` : `${when}. The page stays as it is until ${who} or a curator approves it.`;
  },
  where: 'Where it is',
  stepSent: 'Sent',
  waiting: (owner: string | null): string => (owner ? `Waiting on ${owner}` : 'Waiting for an owner or a curator'),
  /** The first sentence of the spec ("You can send a reminder from tomorrow") is not said: the core sends no reminders. */
  curatorCan: "You're a curator, so you can approve it yourself any time.",
  waitingPlain: 'The owner or a curator can approve it, ask you a question, or reject it with a reason.',
  answerOf: (owner: string | null): string => (owner ? 'Their answer' : 'The answer'),
  answerBody: 'Shows on your Mine page, under Your suggestions.',
  sentWhen: (day: string, time: string): string => `${day}, ${time}`,
  youSent: 'What you sent',
  why: 'Why:',
  from: 'From:',
  backToMine: 'Back to Mine',
  approveMyself: 'Approve it myself',
  takeBack: 'Take it back',
  /** Own approval. */
  approvedTitle: "You approved your own change; it's in the history",
  approvedLine: (when: string, neu: string | null, team: string, owner: string | null): string =>
    `${when}. The page now ${neu ? `says "${neu}"` : 'has your change'}, and everyone in ${team} sees it.${owner ? ` ${owner} owns the page and gets no message about it.` : ''}`,
  history: 'What the history says',
  historyLine: (what: string, person: string, when: string): string => `${what}. Suggested and approved by ${person}, ${when}.`,
  changed: (old: string | null, neu: string | null): string => (old && neu ? `Changed "${old}" to "${neu}"` : neu ? `Added "${neu}"` : old ? `Took out "${old}"` : 'Changed the words of the page'),
  openPage: 'Open the page',
  seeHistory: 'See the history',
  /** NOT DRAWN: what is said of a suggestion somebody else decided. */
  approvedByTitle: (who: string): string => `${who} approved it`,
  approvedByLine: (who: string, on: string): string => `By ${who} on ${on}. It's live.`,
  rejectedTitle: (who: string): string => `${who} rejected it`,
  reasonLabel: 'The reason',
  withdrawnTitle: 'You took this back',
  withdrawnBody: 'Nothing changed on the page.',
  expiredTitle: "Nobody decided within 7 days",
  expiredBody: 'Nothing changed on the page. You can send it again.',
  sendAgain: 'Send it again',
  /** A question for the person who suggested it. */
  questionTitle: (who: string | null): string => (who ? `${who} has a question` : 'You have a question'),
  questionBody: 'Answer it, or change the words. The page stays as it is until then.',
  answerLabel: 'Your answer',
  wordsLabel: 'The words, if you want to change them',
  sendAnswer: 'Send my answer',
  sendWords: 'Send it again with these words',
  answerNeeded: 'Add your answer.',
  /** The page was saved again after this was written. */
  pageChangedTitle: 'The page changed after you wrote this',
  pageChangedBody: 'Nothing you wrote is lost. Suggest it again on the page as it is now.',
  suggestAgain: 'Suggest it again',
  failedTitle: "That didn't send",
  failedBody: "Nyx couldn't be reached. Your words are still in the boxes below, and nothing was lost.",
  tryAgain: 'Try sending again',
  refused: 'Nyx refused it. Nothing was sent.',
  maybeTitle: 'That may have been sent',
  maybeBody: (): { before: string; link: string; after: string } => ({ before: 'Check ', link: 'Mine', after: ', under Your suggestions, before you do it again.' }),
  goneTitle: "That suggestion isn't there any more",
  goneBody: 'Your words are still below.',
  decidedFirstTitle: 'It was decided while you had it open',
  decidedFirstBody: 'Nothing was sent. Your words are still below.',
  notSent: 'Not sent yet. Your words are kept on this device as you type.',
} as const;

export const BOARD_WORDS = {
  intro: (team: string): string =>
    `Changes people suggested. You decide because you own the page or you're the curator for ${team}. You can approve your own changes too. Every decision goes in the history.`,
  filtersName: 'Show',
  forYou: (n: number): string => `For you, ${n}`,
  yours: (n: number): string => `Yours, ${n}`,
  decided: 'Decided',
  open: 'Open',
  /** NOT DRAWN: the row's one line of what changes: the person, and the reason they gave (the contract has no shorter summary). */
  what: (who: string, summary: string): string => (summary ? `${who}: ${summary}` : `${who} suggested a change.`),
  mineWhat: (summary: string): string => (summary ? `You: ${summary}` : 'You suggested a change.'),
  owns: 'You own this page.',
  curator: "You're the curator.",
  yoursWhy: 'Your own change.',
  /** "Sent yesterday at 3:20 PM", "Sent Dec 4". */
  sent: (when: string): string => `Sent ${when}`,
  waiting: (n: number): string => `Waiting ${n} days`,
  checkTitle: 'Pages to check again',
  checkLine: (place: string, date: string): string => `${place}. You own this page. Review by ${date}`,
  stillRight: 'Still right',
  openPage: 'Open the page',
  nothing: 'Nothing is waiting on you',
  /** NOT DRAWN: the empty Yours and Decided lists. */
  nothingYours: 'You have not suggested anything yet.',
  nothingDecided: 'Nothing has been decided yet.',
  /** NOT DRAWN: what a row of Yours or Decided says of its state. */
  state: { open: 'Waiting', changes_requested: 'Question', merged: 'Approved', rejected: 'Rejected', withdrawn: 'Taken back', expired: 'Expired' },
  decidedLine: (state: string, who: string | null, when: string): string => `${state}${who ? ` by ${who}` : ''}, ${when}`,
  checkedDone: 'Marked as still right.',
  checkedMoved: 'That page changed since. Open it and check it again.',
  checkedFailed: "That didn't save. Try again.",
  checkedMaybe: 'That may have been saved. Open the page to see.',
  checkedRefused: 'Nyx refused it. Nothing changed.',
  /** NOT DRAWN: the list was cut. */
  more: 'More than this is not shown here.',
} as const;

const DID = { approved: 'approved this', rejected: 'rejected this', asked: 'asked a question', withdrawn: 'took this back', expired: 'let this run out' } as const;

export const REVIEW_WORDS = {
  back: 'Reviews',
  opened: (who: string, when: string, asOwner: boolean): string =>
    `${who} suggested this change on ${when}. You can decide because ${asOwner ? 'you own this page' : 'you are the curator'}.`,
  legend: (who: string): string => `Crossed out is what goes away. Underlined is what's new. The page hasn't changed since ${who} wrote this.`,
  legendDecided: "Crossed out is what goes away. Underlined is what's new.",
  now: 'The page now',
  withChange: 'With the change',
  before: 'Before',
  why: 'Why:',
  from: 'From:',
  decision: 'Your decision',
  decisionBody: (team: string): string => `If you approve, everyone in ${team} sees the new version right away. The old one stays in History.`,
  approve: 'Approve',
  ask: 'Ask a question',
  reject: 'Reject',
  askTitle: (who: string): string => `Ask ${who} a question`,
  askLabel: 'Your question',
  askBody: (who: string): string => `${who} can answer or change the words. It comes back to your queue when they do. The page stays as it is.`,
  askSend: 'Send the question',
  goBack: 'Go back',
  rejectTitle: 'Reject this change',
  rejectLabel: 'Your reason',
  rejectHint: (who: string): string => `Needed. ${who} sees these exact words on their Mine page.`,
  rejectSend: 'Reject with this reason',
  /** Your own. */
  yourOwn: (when: string): string => `You suggested this change on ${when}.`,
  ownTitle: 'This is your own change',
  ownCurator: (owner: string | null): string =>
    `You can approve it because you're the curator. The history will say you suggested it and you approved it.${owner ? ` ${owner} owns the page and gets no message about it.` : ''}`,
  ownOwner: 'You can approve it because you own this page. The history will say you suggested it and you approved it.',
  approveOwn: 'Approve my own change',
  leaveFor: (owner: string): string => `Leave it for ${owner}`,
  takeBack: 'Take it back',
  ownDoneTitle: "You approved your own change; it's in the history",
  ownDoneBody: (time: string, owner: string | null): string => `It's live as of ${time}.${owner ? ` ${owner} owns this page and gets no message about it.` : ''}`,
  seeHistory: 'See the history',
  nextReview: 'Next review',
  /** Already decided. `when` is "today at 9:31 AM". */
  decidedTitle: 'You already decided this',
  youApproved: (when: string, proposer: string): string => `You approved it ${when}, and it's live. ${proposer} has been told. There's nothing left to do here.`,
  youRejected: (when: string, proposer: string): string => `You rejected it ${when}. ${proposer} has been told. There's nothing left to do here.`,
  /** NOT DRAWN: you asked, and the question is out. */
  youAskedTitle: (who: string): string => `You asked ${who} a question`,
  youAskedBody: (who: string): string => `It comes back to your queue when ${who} answers. Until then the page stays as it is.`,
  yourQuestion: 'Your question',
  /** NOT DRAWN: somebody else decided before you opened it. */
  othersTitle: (who: string): string => `${who} decided this`,
  othersLine: (who: string, did: keyof typeof DID, when: string): string => `${who} ${DID[did]} ${when}. There's nothing left to do here.`,
  /** Beaten to it. */
  beatenTitle: 'Someone else decided first',
  beatenBody: (who: string, asOwner: boolean | null, did: keyof typeof DID, time: string, mine: 'approval' | 'rejection' | 'question', proposer: string): string =>
    `${who}${asOwner === true ? ', who owns this page,' : asOwner === false ? ', the curator,' : ''} ${DID[did]} at ${time}, while you had it open. Your ${mine} was not sent, and ${proposer} hasn't seen it.`,
  /** NOT DRAWN: the core did not say who decided first, or what. */
  beatenUnknown: 'Someone else decided this first.',
  /** NOT DRAWN: taking back one's own change that was decided while it was open. */
  beatenOwn: (who: string, did: keyof typeof DID, time: string): string => `${who} ${DID[did]} at ${time}, while you had it open. Taking it back was not sent.`,
  /** NOT DRAWN: the words changed while the person had it open: a button that says they have read it again. */
  reread: 'I have read it again',
  beatenWords: (mine: 'reason' | 'question'): string => `The ${mine} you wrote is still here:`,
  suggestWithReason: 'Suggest a change with this reason',
  openPage: 'Open the page',
  /** The page changed since the change was written. */
  moved: (who: string): string => `The page has changed since ${who} wrote this. The left side shows today's version.`,
  /** NOT DRAWN: the suggester can no longer see this place. */
  leftTitle: (who: string): string => `${who} can no longer see this place`,
  leftBody: 'You can reject this change, but not approve it or ask a question.',
  /** NOT DRAWN: the change is bigger than the core will show. */
  tooLarge: 'The change is too large to show.',
  /** NOT DRAWN: the writer changed the words while this was open. */
  changedTitle: 'The words changed while you had this open',
  changedBody: (who: string): string => `${who} answered, or changed the words. Nothing was sent. Read it again; what you wrote is still here.`,
  withdrawnLine: (who: string): string => `${who} took this back. There's nothing left to do here.`,
  expiredLine: "Nobody decided within 7 days. Nothing changed. There's nothing left to do here.",
  /** NOT DRAWN: the lines under the diff, for fields that are not the words of the page. */
  otherChanges: 'Other changes',
  fieldNames: { title: 'Title', one_line: 'One line', aliases: 'Other names', section: 'Section', review_by: 'Review by', source: 'Source', checked_date: 'Checked' } as Record<string, string>,
  /** NOT DRAWN: said only to a screen reader. */
  removed: 'Removed: ',
  added: 'Added: ',
  leftOut: 'Text that did not change is left out here.',
  noWords: '(nothing)',
  failedTitle: "That didn't send",
  failedBody: "Nyx couldn't be reached. Your words are still in the box below, and nothing was lost.",
  tryAgain: 'Try sending again',
  refused: 'Nyx refused it. Nothing was sent.',
  maybeTitle: 'That may have been sent',
  maybeBody: (): { before: string; link: string; after: string } => ({ before: 'Open ', link: 'Reviews', after: ' and look before you do it again.' }),
  goneTitle: "That change isn't there any more",
  goneBody: 'Your words are still below.',
  reasonNeeded: 'Add your reason.',
  questionNeeded: 'Add your question.',
  notSent: 'Not sent yet. Your words are kept on this device as you type.',
  count: (n: number): string => plural(n, 'line', 'lines'),
} as const;
