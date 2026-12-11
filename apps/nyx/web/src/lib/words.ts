// Every string a person sees lives here, so wording changes in one place. Quoted from docs/UI-SPEC.md section 5 and the boards.
// Words that are on no board and not in section 5 are marked "NOT DRAWN" so they can be listed and checked with the owner.
import { formatTimeHM } from './dates.ts';
import type { ReviewLabel } from './review.ts';
import type { Place, SourceKind } from './server/types.ts';
import { HISTORY_WORDS } from './words-history.ts';
import { BOARD_WORDS, REVIEW_WORDS, SUGGESTION_WORDS, SUGGEST_WORDS } from './words-reviews.ts';
import { EXPLORE_WORDS } from './words-explore.ts';
import { IMPORT_WORDS } from './words-import.ts';
import { NEW_PAGE_WORDS, TEAM_WORDS } from './words-team.ts';

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

const KIND_LABEL: Record<SourceKind, string> = { mail: 'Mail', calendar: 'Calendar', chat: 'Chat messages', meetings: 'Meetings', files: 'Files' };
const KIND_SHORT: Record<SourceKind, string> = { mail: 'mail', calendar: 'calendar', chat: 'chat', meetings: 'meetings', files: 'files' };
const PLACE: Record<Place, string> = { mine: 'Mine', team: 'My team', company: 'Company' };

export const W = {
  brand: 'Nyx',
  skipToContent: 'Skip to content', // NOT DRAWN (kept from the skeleton)
  signedOut: "You're signed out", // NOT DRAWN: shown only for the moment before a person is sent to sign in
  notFound: "There's no page here", // NOT DRAWN (kept from the skeleton)
  unreachable: "Nyx can't be reached right now. Try again in a minute.", // NOT DRAWN (the lead's words)
  untitled: 'Untitled', // NOT DRAWN: shown in place of a title that is empty
  moreNotShown: 'More than this is not shown here.', // NOT DRAWN: after a list that was cut
  titleOf: (t: string): string => (t.trim() ? t : 'Untitled'),
  textCut: 'The rest of this page is too long to show here.', // NOT DRAWN
  wentWrong: 'Something went wrong', // NOT DRAWN (kept from the skeleton)
  titleSuffix: ' · Nyx',

  // Shell
  nav: { mine: 'Mine', team: 'My team', company: 'Company', search: 'Search', explore: EXPLORE_WORDS.name, reviews: 'Reviews', settings: 'Settings', main: 'Main' },
  /** The gear's panel: the look of the app. */
  theme: { appearance: 'Appearance', dark: 'Dark', light: 'Light' },
  reviewsTab: (n: number): string => (n > 0 ? `Reviews ${n}` : 'Reviews'),
  /** A person in no team: no team name (the company alone). */
  companyTeamLine: (company: string, team: string): string => (team ? `${company}, ${team}` : company),
  placeName: (p: Place): string => PLACE[p],

  // Everywhere
  loading: 'Getting your pages',
  stillLoading: 'Still getting your pages',

  // Routes that are only a title in this slice
  titles: { team: 'My team', company: 'Company', search: 'Search', explore: EXPLORE_WORDS.name, reviews: 'Reviews', settings: 'Settings' },

  // Search (UI-SPEC section 5, "Search."; the boards Search-1280, SearchNone-1280 and the two phone boards). Words marked NOT DRAWN are on no board.
  search: {
    field: 'What are you looking for?',
    /** NOT DRAWN: what a screen reader calls the group of place filters. */
    filtersName: 'Places',
    filters: { all: 'All places', mine: 'Mine', team: 'My team', company: 'Company' },
    pages: (n: number): string => plural(n, 'page', 'pages'),
    /** "Checked [date], owner [person]": a part that is not known is left out. The owner is "you" for the reader's own page. */
    checked: (date: string | null, owner: string | null): string => {
      const line = [date ? `Checked ${date}` : null, owner ? `owner ${owner}` : null].filter(Boolean).join(', ');
      return cap(line);
    },
    you: 'you',
    disagrees: (place: string): string => `Disagrees with a page in ${place}`,
    late: (n: number): string => `Review ${plural(n, 'day', 'days')} late`,
    noneTitle: (where: string): string => `Nyx has nothing on this in ${where}`,
    noneBody: (words: string): string => `There's no page about "${words}" here. It may be in another place, or nobody has written it down yet.`,
    /** NOT DRAWN: "[place]" in the title above, when no place is picked. */
    everywhere: 'all places',
    /** NOT DRAWN: the link to the next page of results ("Next 25 pages"), and the quiet line above a page after the first ("26\u201350 of 90"). */
    next: (n: number): string => `Next ${plural(n, 'page', 'pages')}`,
    range: (a: number, b: number, total: number): string => `${a}\u2013${b} of ${total}`,
    lookEverywhere: 'Look in all places',
    startPage: 'Start a page in Mine',
    /** NOT DRAWN: said when "Start a page in Mine" did not work. */
    startFailed: "That didn't start. Nothing was made.",
  },

  /** The guided import: words-import.ts. */
  import: IMPORT_WORDS,

  /** The My team and Company lists, and the new shared page: words-team.ts. */
  team: TEAM_WORDS,
  newPage: NEW_PAGE_WORDS,
  /** Suggest a change, the suggestion's own page, the Reviews board and one review: words-reviews.ts. */
  suggest: SUGGEST_WORDS,
  suggestion: SUGGESTION_WORDS,
  board: BOARD_WORDS,
  review: REVIEW_WORDS,
  /** History, and Bring this version back: words-history.ts. */
  history: HISTORY_WORDS,
  /** Explore: the page tree and the pages-and-links view: words-explore.ts. */
  explore: EXPLORE_WORDS,

  // Mine
  mineTitle: 'Mine',
  mineOnly: "Only you and your Claude can see what's here.",
  sections: { brief: "Today's brief", openItems: 'Open items', reviews: 'Reviews waiting on you', suggestions: 'Your suggestions', recent: 'Recent pages' },
  briefHeader: (dayLong: string, arrived: string): string => `${dayLong}, arrived ${arrived}`,
  /** `days` is given for a brief read on another day: then "today and tomorrow" becomes the two dates. */
  source: (kind: SourceKind, worked: boolean, readUpTo: string | null, reason: 'signed_out' | 'other' | null, days?: [string, string]): string => {
    const label = KIND_LABEL[kind];
    if (!worked) return `${label} failed${reason === 'signed_out' ? ': signed out' : ''}.`;
    if (readUpTo) return `${label}, read up to ${readUpTo}`;
    return kind === 'calendar' ? (days ? `Calendar, ${days[0]} and ${days[1]}` : 'Calendar, today and tomorrow') : label;
  },
  reconnect: (kind: SourceKind): string => `Reconnect ${KIND_SHORT[kind]}`,
  parts: { needs: 'Needs you', today: 'Today', changed: 'Changed since yesterday', due: 'Due in the next 48 hours' },
  /** For a brief read on another day (a tab left open past midnight): the brief's title and the two parts that say today and yesterday say the dates instead. */
  datedBrief: (weekday: string): string => `${weekday}'s brief`,
  datedChanged: (since: string): string => `Changed since ${since}`,
  partSource: (kind: SourceKind | null, sender: string | null, when: string | null): string =>
    [kind ? KIND_SHORT[kind] : null, sender, when].filter(Boolean).join(', '),
  makeBrief: "Make today's brief now",
  /** What the brief button copies, exactly (WEB-NOTES). */
  briefRequest: "Make today's Nyx brief now: read my mail, calendar, chat messages and meetings since the last brief, save what's worth keeping to Mine, and write today's brief.",
  copied: 'Copied',
  copyNote: 'Copies the request. Paste it to Claude Code.',
  makeBriefNote: 'Copies the request. Paste it to Claude Code. This version stays in your history.',
  notArrivedTitle: "Today's brief hasn't arrived",
  notArrivedWhen: (dayLong: string, due: string, now: string): string => `${dayLong}, due ${due}, it's now ${now}`,
  notArrivedRun: (start: string, end: string): string =>
    `Your morning run started at ${start} and ended at ${end} without saving anything to Nyx. You didn't do anything wrong, and nothing was lost.`,
  /** Its own line before the button, always (the run line above it is told only when the core has run times, which it has not for a morning with nothing saved). */
  makeBriefTime: 'Making it now takes about three minutes.',
  // A core with no brief routes yet (it answers 404): the earlier-brief page says so, plainly. Words as the lead gave them.
  briefNotReady: { title: "That brief isn't ready yet", body: "Nyx can't open earlier briefs on this server yet.", goToMine: 'Go to Mine' },
  readPrevious: (weekday: string): string => `Read ${weekday}'s brief`,
  // Plain text: Settings has no Morning brief section to link to yet.
  notArrivedNote: 'The button copies the request. Paste it to Claude Code. If this happens two days running, check your morning run in Settings.',

  /** An item's line: the due day (a date, no time), and where it came from when the core says. Empty when there is neither. */
  openItemDue: (due: { when: string; time: string | null } | null, src: { kind: SourceKind; on: string | null } | null): string => {
    const from = src ? `from ${KIND_SHORT[src.kind]}${src.on ? ` on ${src.on}` : ''}` : null;
    const at = due?.time ? ` at ${due.when === 'today' && due.time === '12:00' ? 'noon' : formatTimeHM(due.time)}` : '';
    if (!due) return from ? cap(from) : '';
    return `Due ${due.when}${at}${from ? `, ${from}` : ''}`;
  },

  reviewSent: (who: string, when: string): string => `${who}, sent ${when}`,
  openReviews: 'Open reviews',
  nothingWaiting: 'Nothing is waiting on you', // NOT DRAWN (spec section 8)

  suggestionLabel: { approved: 'Approved', question: 'Question for you', rejected: 'Rejected', expired: 'Expired' },
  suggestionApproved: (by: string, on: string): string => `By ${by} on ${on}. It's live.`,
  /** NOT DRAWN beyond the first clause (the lead's words); with no reviewer to name, "Nobody decided". */
  suggestionExpired: (reviewer: string | null): string => (reviewer ? `${reviewer} didn't decide within 7 days. Nothing changed.` : 'Nobody decided within 7 days. Nothing changed.'),
  suggestionAnswer: (text: string, first: string, on: string): string => `"${text}" ${first}, ${on}`,

  recentLine: (place: Place, when: string): string => `${PLACE[place]}, changed ${when}`,

  welcome: (first: string): string => `Welcome, ${first}`,
  welcomeSub: 'Set up takes about 12 minutes',
  welcomeBody:
    'Nothing is saved here yet. Connect your Claude and answer its six questions there. You check the answers here, and Nyx writes your first three pages and your first brief.',
  /** With pages already in Mine (from an import): the first sentence of the card is their count, and the rest is as it was. */
  welcomeBodyImported: 'Connect your Claude and answer its six questions there. You check the answers here, and Nyx writes your first three pages and your first brief.',
  pagesFromImport: (n: number): string => `${plural(n, 'page', 'pages')} from your import`,
  setUp: 'Set up Nyx',
  liveHere: 'What will live here',
  /** The morning run is off by default: "every workday at [time]" is only said when it is on. */
  liveHereBrief: (time: string | null): string => `What needs you, what's on today and what changed${time ? `, every workday at ${time}` : ''}.`,
  liveHereItems: ["Today's brief", 'Open items', 'Reviews and suggestions'] as const,
  liveHereOpenItems: "Things you said you'd do, each with where it came from.",
  liveHereReviews: 'Changes waiting on you, and what happened to the ones you sent.',
  alreadyRead: 'You can already read',
  readableLine: (name: string, n: number): string => `${name}, ${plural(n, 'page', 'pages')}`,

  tryAgain: 'Try again',

  // Sign in and Choose a password: not drawn by any board, so every word here is NOT DRAWN (the lead's words, except where marked)
  signIn: {
    title: 'Sign in',
    google: 'Sign in with Google',
    username: 'Username',
    password: 'Password',
    show: 'Show', // NOT DRAWN, mine
    hide: 'Hide', // NOT DRAWN, mine
    button: 'Sign in',
    forgot: 'Forgot it? Ask the person who invited you for a new link.',
    adminLink: 'Got a link from your admin? Use your username below.',
    errors: {
      no_match: "That username and password don't match.",
      too_many: 'Too many tries. Wait a minute, then try again.',
      too_long: 'Use at most 256 characters.',
      not_allowed: "Google sign-in didn't work for Nyx. Try again, or ask the person who invited you.",
    },
  },
  choosePassword: {
    title: 'Choose a password',
    username: 'Username', // (shown, never posted)
    password: 'Choose a password',
    again: 'Type it again', // NOT DRAWN, mine
    button: 'Save password',
    usernameHint: "This is your username. You'll sign in with it.",
    checking: 'Checking your link…',
    errors: {
      link_dead: "This link doesn't work. It may have been cut short when it was copied, already used, or be more than 3 days old. Ask for a new one.",
      too_short: 'Use at least 12 characters.',
      too_long: 'Use at most 256 characters.',
      too_common: 'That password is too common. Choose another.',
      too_many: 'Too many tries. Wait a minute, then try again.',
      mismatch: "Those two don't match.",
    },
  },

  // Set-up (WEB-NOTES, which come after the spec, then the spec's own words and the boards). Words on no board and not in the notes are marked NOT DRAWN.
  sourceName: (k: SourceKind): string => KIND_LABEL[k],
  /** Said, under "What your Claude can read" here and in Settings. */
  claudeCodeNote: "Nyx works best in Claude Code, where your agent looks things up for you. In Claude's chat you can ask Nyx directly, but it won't look by itself.",
  setup: {
    stepsLabel: 'Set-up steps', // NOT DRAWN: said to a screen reader
    steps: ['1. Connect', '2. Questions', '3. Check'] as const,
    stepDone: 'done', // NOT DRAWN: said to a screen reader after a step that has been passed
    finishLater: 'Finish later',
    copy: 'Copy',
    connect: {
      title: 'Connect Claude Code',
      one: 'Open your terminal, paste this and press Enter.',
      two: 'Your browser opens. Sign in to Nyx and approve.',
      three: 'Open Claude Code and say Set up Nyx.',
      copyLinesName: 'the terminal lines', // NOT DRAWN: said to a screen reader after "Copy"
      chat: "Using Claude's chat instead? On some company accounts only an admin can add Nyx there. If you can: Settings, then Connectors, then Add, and paste this address.",
      copyAddressName: 'the address', // NOT DRAWN: said to a screen reader after "Copy"
      movesOn: 'This page moves on by itself when Claude is connected.',
      failedTitle: "That didn't connect",
      failedBody: "Nyx hasn't heard from Claude Code yet. Paste the lines again, and sign in when your browser opens.",
      done: 'That part is done. Check what it can read, then carry on.',
      connected: 'Claude is connected',
      signedInAs: (name: string): string => `Signed in as ${name}`,
      canRead: 'What your Claude can read',
      canReadNote: 'You turn these on in Claude. The more it can read, the more the brief covers. Nyx itself never sees your mail or messages.',
      none: 'Nothing turned on yet.',
      on: 'On',
      off: 'Off',
      next: 'Next',
    },
    questions: {
      title: 'Say "Set up Nyx" to Claude',
      sub: 'It asks six questions; this page fills in as you answer.',
      copy: 'Copy Set up Nyx',
      request: 'Set up Nyx',
      answeredOf: (n: number, total: number): string => `${n} of ${total} answered`,
      titles: {
        name_voice: 'What to call your Claude, and how it should talk',
        work_team: 'What you really do, and who is on your team',
        off_plate: 'What to take off your plate',
        never: 'What it must never do',
        hours_brief: 'Your hours, and when you want the brief',
        working_on: 'Three things you are working on',
      },
      answered: (time: string | null): string => (time ? `Answered ${time}` : 'Answered'),
      asking: 'Claude is asking this now',
      notYet: 'Not yet',
      saveNote: "Nothing is saved until you've checked your answers on the next page.",
      quietTitle: 'Nothing new for 10 minutes',
      quietBody: (n: number): string => {
        const go = 'Go back to that chat with Claude and say "carry on with Nyx".';
        // NOT DRAWN: the board says "Your three answers are kept." (the spec says [n]); one answer and none say it so it reads right
        return n === 0 ? go : n === 1 ? `Your answer is kept. ${go}` : `Your ${n} answers are kept. ${go}`;
      },
    },
    check: {
      title: "Here's what I understood",
      sub: "Read it through. Fix anything that's off, then save. Nothing is saved yet.",
      rows: {
        name_voice: 'Name and voice',
        work_team: 'Your work',
        off_plate: 'Off your plate',
        never: 'Never',
        hours_brief: 'Hours and brief',
        working_on: 'Working on now',
      },
      alwaysOn: "Always on: never send anything as you that you haven't seen, never touch passwords or sign-ins, never delete what can't be brought back.",
      fix: 'Fix',
      add: 'Add',
      unsaid: "You haven't said yet.",
      fixRequest: (row: string): string => `Change my Nyx answer about ${row}.`,
      save: 'Yes, save this',
      saveRequest: 'Save my Nyx answers as they are.',
      missingTitle: 'One answer is missing',
      missingBody: 'Say at least one thing your Claude must never do. Then you can save.',
    },
    // A core with no set-up yet (it answers 404 to the set-up status): every set-up address says so, plainly. Words as the lead gave them.
    notReady: {
      title: "Set-up isn't ready yet",
      body: "Nyx can't run set-up on this server yet. Your pages and your team's pages work as usual.",
      goToMine: 'Go to Mine',
    },
    // The Saved screen (spec section 5, Done). The words under the three pages on the board are the pages' own text, which the core does not send here: not drawn.
    done: {
      saved: 'Saved',
      savedBody: 'Your answers are in Mine. Only you and your Claude can see them.',
      pages: 'Your first three pages',
      madeFrom: (when: string): string => `Made from your answers, ${when}`,
      readAndFix: 'Read and fix',
      brief: 'Your brief',
      /** The second sentence only while the core says the first one is being made. */
      briefLine: (time: string, making: boolean): string =>
        `Workdays at ${time}, your local time, starting tomorrow.${making ? ' Your first one is being made now and takes about three minutes.' : ''}`,
      goToMine: 'Go to Mine',
      changeAnswer: 'Change an answer',
      changeRequest: 'Change one of my Nyx answers.', // NOT DRAWN: what the button copies (there is no write call), the notes' pattern
    },
  },

  // A page
  back: (p: Place): string => PLACE[p],
  placeLine: (p: Place, team: string, company: string): string => (p === 'mine' ? 'Mine, only you can see this' : p === 'team' ? (team ? `My team, ${team}` : 'My team') : `Company, ${company}`),
  editPage: 'Edit this page',
  suggestForTeam: 'Suggest it for My team',
  deletePage: 'Delete this page',
  deleteNote: "It moves to Deleted for 30 days, then it's gone.", // NOT DRAWN (the lead's words)
  /** Delete on a page of mine: the confirm and, on Mine afterwards, the note (the lead's words; the body of the confirm is NOT DRAWN, spec section 5 has none). */
  deleteConfirmTitle: 'Delete this page?',
  deleteConfirmBody: "It's gone from Mine now and deleted for good after 30 days.",
  keepIt: 'Keep it',
  deletedNote: 'Deleted, 30 days then gone.',
  /** After a delete, on Mine: the one-time note's button and its line, and what a restore says. */
  bringItBack: 'Bring it back',
  backInMine: 'Back in Mine.',
  restoreGone: "That page can't come back. It may be gone for good.",
  restoreFailed: "That didn't work. Try again.",
  restoreAlso: 'Claude can also bring it back for 30 days.',
  /** A delete that met a newer version: nothing to pick, so not the editor's conflict words. NOT DRAWN. */
  deleteConflictTitle: 'This page changed',
  deleteConflictBody: (who: string, time: string): string => `${who} saved a new version at ${time}, so it wasn't deleted. Here is the page now. Delete it again if you still want to.`,
  /** A delete the core refused (403 or 422): NOT DRAWN. */
  deleteRefusedTitle: "That wasn't deleted",
  deleteRefusedBody: 'Nyx refused it. Nothing changed.',
  suggestChange: 'Suggest a change',
  /** Never a guess at a pronoun: the owner's name, then "The owner or a curator decides." */
  whoDecides: (owner: string, mine: boolean): string => (mine ? 'You own this page.' : `${owner} owns this page. The owner or a curator decides.`),
  facts: { owner: 'Owner', source: 'Source', checked: 'Checked', reviewBy: 'Review by' },
  you: 'You',
  announceMine: 'Mine', // read out when the page's content has arrived
  savedAt: (time: string): string => `Saved at ${time}`,
  savedNote: 'Your Claude reads this version from now on. The old one is in History.',
  relatedTitle: 'Related pages',
  relatedLine: (p: Place, checked: string): string => `${PLACE[p]}, checked ${checked}`,
  historyTitle: 'History',
  olderVersions: 'See older versions',
  disagreeTitle: 'This page disagrees with another page',
  disagreeBody: (a: string, b: string, clause: string | null): string =>
    `Both stay as they are until an owner or curator decides which is right. Until then, check with ${a} or ${b} ${clause ?? 'before you rely on it'}.`,
  /** The same, from the owners the API names (any number; none of them the reader). NOT DRAWN beyond the board's sentence: the API has no clause of its own, so the default one is said. */
  disagreeBodyOf: (owners: string[]): string =>
    `Both stay as they are until an owner or curator decides which is right. Until then, check with ${owners.length ? owners.join(' or ') : 'the owners'} before you rely on it.`,
  /** NOT DRAWN: the contract gives the other side's dates, and its source date may be missing. */
  disagreeChecked: (checked: string): string => `Checked ${checked}`,
  /** NOT DRAWN: the contract has the newest version's number and who saved it, not what changed. */
  lastChange: (n: number, who: string | null, selfApproved: boolean): string =>
    `Version ${n}${who ? `, ${selfApproved ? 'suggested and approved' : 'saved'} by ${who}` : ''}`,
  linkedFromTitle: 'Linked from', // NOT DRAWN as such: the lead's ruling names the line, "Linked from", at the foot of a page

  thisPage: (p: Place): string => `This page, ${PLACE[p]}`,
  otherPage: (title: string, p: Place): string => `${title}, ${PLACE[p]}`,
  disagreeSources: (sourceDate: string, checked: string): string => `Source dated ${sourceDate}, checked ${checked}`,
  disagreeOwner: (name: string): string => `Owner: ${name}`,
  openOther: (title: string): string => `Open ${title}`,
  /** The Editor and its Discard and Conflict screens (UI-SPEC section 5, "Editor."). Words marked NOT DRAWN are on no board. */
  edit: {
    title: 'Edit this page',
    sub: 'Mine, only you can see this. Your Claude reads the new version as soon as you save.',
    fields: { title: 'Title', oneLine: 'One line', body: 'The page', source: 'Source', sourceLink: 'Source link', sourceDate: 'Source date', reviewBy: 'Review by' },
    hints: { oneLine: 'What the page is for, in one sentence.', source: 'Where this comes from.', sourceDate: 'When the source was written.', reviewBy: "We'll ask you to check it then." },
    save: 'Save',
    discard: 'Discard changes',
    notSaved: 'Not saved yet. Your draft is kept on this device as you type.',
    discardTitle: 'Discard your changes?',
    discardBody: (what: string, since: string): string => `The ${what} since ${since} will be gone. The saved page stays as it is.`,
    keepEditing: 'Keep editing',
    // what the changes were, for the question above: NOT DRAWN (the board's own example is not in the spec)
    changeNames: { title: 'the title', oneLine: 'the one line', body: 'the page', source: 'the source', sourceDate: 'the source date', reviewBy: 'the review date' },
    changesTo: (list: string): string => `changes to ${list}`,
    failedTitle: "That didn't save",
    failedBody: "Nyx couldn't be reached. Your words are still in the box below, and nothing was lost.",
    tryAgain: 'Try saving again',
    conflictTitle: 'Someone else changed this page',
    conflictBody: (who: string, time: string): string => `${who} saved a new version at ${time}, while you were editing. Nothing you wrote is lost. Pick what to keep.`,
    conflictSaved: (time: string, who: string): string => `Saved at ${time} by ${who}`,
    conflictMine: 'What you wrote',
    both: 'Put both in the page',
    keepMine: 'Keep what I wrote',
    keepSaved: 'Keep the saved one',
    stays: 'Whatever you pick, the other version stays in History.',
    /** NOT DRAWN: said in place of a name when the contract does not say who saved the other version. */
    someone: 'Someone',
    /** NOT DRAWN: what a field says when the core refuses it (the core's own text is never shown). */
    errors: {
      required: (field: string): string => `Add ${field}.`,
      too_long: (max: number): string => `Use at most ${max.toLocaleString('en-US')} characters.`,
      bad_format: (field: string): string => `Check ${field}.`,
      other: 'Check the fields and try again.',
    },
    errorNames: { title: 'a title', oneLine: 'a line about the page', body: 'the words of the page', sourceText: 'where this comes from', sourceLink: 'the link', sourceDate: 'the date of the source', reviewBy: 'the date' },
    errorChecks: { title: 'the title', oneLine: 'the one line', body: 'the page', sourceText: 'the source', sourceLink: 'the link', sourceDate: 'the source date', reviewBy: 'the review date' },
    maxChars: { title: 200, oneLine: 500, body: 200_000, sourceText: 500 },
  },
  inDate: 'In date',
  daysLate: (n: number): string => `${plural(n, 'day', 'days')} late`,
  dueIn: (n: number): string => `Due in ${plural(n, 'day', 'days')}`,
  /** The label beside "Review by" on a page: "In date" or "[n] days late". */
  pageReview: (l: ReviewLabel): { text: string; tone: 'plain' | 'amber' } =>
    l.kind === 'late' ? { text: W.daysLate(l.days), tone: 'amber' } : { text: W.inDate, tone: 'plain' },
  /** The label in a list row: nothing until 7 days before, then amber. */
  listReview: (l: ReviewLabel): { text: string; tone: 'amber' } | null =>
    l.kind === 'by' ? null : { text: l.kind === 'due' ? (l.days === 0 ? TEAM_WORDS.dueToday : W.dueIn(l.days)) : W.daysLate(l.days), tone: 'amber' },
} as const;
