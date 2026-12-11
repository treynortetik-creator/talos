// The words of the My team and Company lists and of the new shared page (UI-SPEC section 5, "My team and Company", the Editor's "New shared page" and
// "Missing", and the boards TeamList*, CompanyList*, PageNew*). Used through W.team and W.newPage in words.ts. Words marked NOT DRAWN are on no board and
// not in section 5: the plainest short words, to be checked with the owner.
type Kind = 'team' | 'company';
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const NAME: Record<Kind, string> = { team: 'My team', company: 'Company' };

export const TEAM_WORDS = {
  /** "[Team], [n] pages. Everyone on the team can read them. Owners and curators decide on changes." */
  header: (kind: Kind, name: string, n: number): string =>
    kind === 'team'
      ? `${name}, ${plural(n, 'page', 'pages')}. Everyone on the team can read them. Owners and curators decide on changes.`
      : `${name}, ${plural(n, 'page', 'pages')}. Everyone here can read them. Page owners decide on changes.`,
  /** The header of a place with no pages (the Empty boards). */
  headerEmpty: (kind: Kind, name: string): string => (kind === 'team' ? `${name}. Everyone on the team can read these pages.` : `${name}. Everyone here can read these pages.`),
  searchLabel: (kind: Kind): string => `Search in ${NAME[kind]}`,
  searchHint: 'Type a word or two',
  /** NOT DRAWN: what a screen reader calls the group of filters. */
  filtersName: 'Pages to show',
  filters: { all: (n: number): string => `All, ${n}`, due: (n: number): string => `Review due, ${n}`, yours: (n: number): string => `Yours, ${n}` },
  columns: { page: 'Page', owner: 'Owner', checked: 'Checked', review: 'Review' },
  reviewBy: (date: string): string => `By ${date}`,
  /** NOT DRAWN: said for a page with no review date. */
  noReview: 'No review date',
  seeAll: (n: number): string => `See all ${n}`,
  add: 'Add a page',
  suggest: 'Suggest a new page',
  found: (kind: Kind, n: number, words: string): string => `${plural(n, 'page', 'pages')} with "${words}" in ${NAME[kind]}`,
  noneTitle: (kind: Kind, words: string): string => `Nothing in ${NAME[kind]} about "${words}"`,
  noneBody: 'Try another word, or look in every place.',
  lookEverywhere: 'Look in all places',
  clearSearch: 'Clear the search',
  empty: {
    title: (kind: Kind): string => (kind === 'team' ? 'No pages in My team yet' : 'No Company pages yet'),
    body: (kind: Kind): string =>
      kind === 'team'
        ? 'Team pages hold what your team needs to know. Each one has an owner, a source and a date, so people can trust it.'
        : 'Company pages hold the facts everyone should be able to rely on. Each one has an owner, a source and a date.',
    addFirst: 'Add the first page',
    suggestFirst: 'Suggest the first page',
    backToMine: 'Back to Mine',
  },
  /** NOT DRAWN: the heading of the pages that have no section. */
  otherPages: 'Other pages',
  /** NOT DRAWN: the way back from "See all" of one section. */
  allSections: 'Back to all sections',
  /** NOT DRAWN: said (only to a screen reader) before the owner on a phone, where the column names are not drawn. */
  ownerLabel: 'Owner',
  /** NOT DRAWN: the link to the next rows of one section. */
  morePages: 'More pages',
  /** NOT DRAWN: a filter that leaves nothing. */
  filterNone: 'No pages match.',
  /** NOT DRAWN: a person in no team. */
  noTeamTitle: "You're not in a team yet",
  noTeamBody: 'Team pages show up here once you are in one.',
  /** NOT DRAWN: review label from 0 days left. */
  dueToday: 'Due today',
  /** NOT DRAWN: the one-line note on the list after a new page was sent for approval. */
  sent: (kind: Kind, who: string | null): string => (who ? `Sent to ${who}. The page shows up in ${NAME[kind]} when it is approved.` : 'Sent.'),
} as const;

export const NEW_PAGE_WORDS = {
  title: (kind: Kind): string => `New page for ${NAME[kind]}`,
  sub: (name: string): string => `Everyone in ${name} will be able to read it.`,
  belongsTitle: 'Who it belongs to',
  /** A curator, who can publish it. */
  belongsCurator: (name: string): string => `You'll own this page. You're the curator for ${name}, so you can publish it yourself. The history will say you wrote it and approved it.`,
  /** NOT DRAWN: anyone else; the core makes the person who suggested it the owner. */
  belongsMember: (name: string): string => `A curator for ${name} decides if it goes in. You'll own it if they approve it.`,
  publish: (kind: Kind): string => `Publish to ${NAME[kind]}`,
  askCurator: 'Ask another curator first',
  throwAway: 'Throw it away',
  suggest: 'Suggest a new page',
  missing: { one: 'One thing is missing', two: 'Two things are missing', body: (kind: Kind): string => `A ${kind} page needs a source and its date before it can be sent.` },
  /** NOT DRAWN: the optional section. */
  section: 'Section',
  sectionHint: 'Optional. Pick one or type a new one.',
  /** NOT DRAWN: said when the send did not happen (like the editor's save). */
  failedTitle: "That didn't send",
  failedBody: "Nyx couldn't be reached. Your words are still in the boxes below, and nothing was lost.",
  tryAgain: 'Try sending again',
  refused: 'Nyx refused it. Nothing was sent.',
  /** NOT DRAWN: a send that timed out, dropped, or was answered with a failure: it may have got through. The place's name is a link to its list. */
  maybeTitle: 'That may have been sent',
  maybeBody: (kind: Kind): { before: string; link: string; after: string } => ({ before: 'Check ', link: NAME[kind], after: ' before you send it again.' }),
  /** NOT DRAWN: the place went away (or the person left it) while they wrote. */
  goneTitle: "That place isn't there any more",
  goneBody: 'Your words are still below.',
  /** NOT DRAWN: the core has nobody who could decide on a new page here. */
  nobodyDecides: 'Nobody can decide on pages here yet. Ask to be made a curator.',
  notSent: 'Not sent yet. Your draft is kept on this device as you type.',
} as const;
