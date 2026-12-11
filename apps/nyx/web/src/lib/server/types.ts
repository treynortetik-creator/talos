// What the core sends each screen, as the app reads it. The API's own shapes (docs/API.md) are mapped into these in validate.ts;
// the page shapes further down are PROVISIONAL (see paths.ts). Day = 'YYYY-MM-DD' in the person's zone; Instant = ISO time with a zone.
export type Day = string;
export type Instant = string;

/** The session cookie's value (never its name, never anything else of the request's cookies). It stays on the server. */
export type Session = { cookie: string };

export type Person = { name: string; first: string };
/** The signed-in person. `id` is stable for the person (never the session); it stays on the server and is never sent to the browser. */
export type ShellPerson = Person & { id: string };

/** What the browser is sent of the shell: no person id. */
export type PublicShell = Omit<Shell, 'person'> & { person: Person };

export type Place = 'mine' | 'team' | 'company';
export type SourceKind = 'mail' | 'calendar' | 'chat' | 'meetings' | 'files';

/** Shell: person name, company name, team name (empty for a person in no team), reviews waiting. `zone` is added: every time is shown in it (UTC while not set). */
export interface Shell {
  person: ShellPerson;
  company: string;
  /** The company's id, for its list: the company is not in `teams`. */
  companyId: string;
  team: string;
  /** The first team's id (empty for a person in no team). Not a secret: the browser is sent it. */
  teamId: string;
  zone: string;
  /** False while the person's zone has never been set: the browser sends its own once. */
  zoneSet: boolean;
  reviewsWaiting: number;
}

/** The core's `brief_due.status`. */
export type BriefStatus = 'none_yet' | 'not_yet' | 'due' | 'arrived' | 'paused' | 'not_a_workday';
export type BriefState = 'arrived' | 'partial' | 'missing';
export type BriefPartName = 'needs' | 'today' | 'changed' | 'due';

export interface BriefSource {
  kind: SourceKind;
  worked: boolean;
  readUpTo: Instant | null;
  /** Only the reasons we have words for. Anything else is 'other'. */
  reason: 'signed_out' | 'other' | null;
}
export interface BriefPart {
  part: BriefPartName;
  text: string;
  /** Free text from the core: plain text only. The kind is null when the core's is not one we know. */
  source: { kind: SourceKind | null; sender: string | null; at: Instant | null; link: string | null } | null;
}
export interface Brief {
  /** The day this brief is for. */
  date: Day;
  /** The core's own word for "this brief is for today": never worked out here. */
  isToday: boolean;
  arrivedAt: Instant | null;
  state: BriefState;
  run: { start: Instant; end: Instant } | null;
  sources: BriefSource[];
  parts: BriefPart[];
}
/** A brief read from the brief endpoints: `truncated` when a text was longer than we show and was cut (the page says so). */
export type ApiBrief = Omit<Brief, 'isToday'> & { truncated: boolean };
export interface OpenItem {
  id: string;
  text: string;
  due: Day | null;
  done: boolean;
  /** Null: the line says nothing of where it came from. */
  source: SourceKind | null;
}
export interface ReviewWaiting {
  id: string;
  title: string;
  suggester: Person;
  sentAt: Instant;
}
export interface Suggestion {
  id: string;
  /** Null for a new page: no link. */
  pageId: string | null;
  title: string;
  state: 'approved' | 'question' | 'rejected' | 'expired';
  /** The question or the reason (the deciding person's own words, untrusted plain text); empty for approved and expired. */
  answer: string | null;
  /** The person who decided (or asked); for expired, the reviewer, or null when there was none. */
  by: Person | null;
  on: Instant;
}
export interface RecentPage {
  id: string;
  title: string;
  place: Place;
  at: Instant;
}

export interface MineNew {
  setUp: false;
  now: Instant;
  welcome: {
    /** `HH:MM`, null when the core did not say. */
    briefTime: string | null;
    /** The morning run is off by default: the screen promises it only when it is on. */
    briefEnabled: boolean;
    team: { name: string; pages: number } | null;
    company: { name: string; pages: number } | null;
    /** The pages in Mine (`mine.page_count`, in every set-up state); null when the core does not say (an older core). */
    minePages: number | null;
    /** The newest of them, for a link: what the core listed (up to 10), newest first. */
    mineFirst: RecentPage | null;
  };
}
export interface MineSetUp {
  setUp: true;
  /** The core's clock; compared with the person's zone for every "today". */
  now: Instant;
  status: BriefStatus;
  hasHadBrief: boolean;
  /** Today's due time for the brief; null when paused or not a workday. */
  dueAt: Instant | null;
  /** The newest brief, or null. */
  brief: Brief | null;
  openItems: OpenItem[];
  reviews: ReviewWaiting[];
  suggestions: Suggestion[];
  recent: RecentPage[];
  /** A list or a text was longer than we show and was cut: the screen says so. */
  truncated: boolean;
}
export type Mine = MineNew | MineSetUp;

/** An owner. The app never guesses a pronoun for anyone, so the data does not carry one. */
export interface PagePerson extends Person {
  me: boolean;
}
/** A page this one disagrees with (docs/API.md 6.3): the other page, its one line, and the dates of its side. */
export interface Disagreement {
  id: string;
  title: string;
  place: Place;
  placeName: string;
  /** The other page's owner; the contract allows none. */
  owner: Person | null;
  /** The other side's statement is its one line (plain text; the contract has no other). */
  oneLine: string;
  sourceDate: Day | null;
  checked: Day;
}
/** A page that links here, as the server worked it out for this reader. */
export interface LinkedFrom {
  id: string;
  title: string;
  place: Place;
  placeName: string;
}
/** A page link in a page's text, as the server worked it out for this reader: the raw text between [[ and ]], and the page it opens. */
export interface PageLink {
  raw: string;
  id: string;
}
export interface Review {
  by: Day;
  status: 'ok' | 'due_soon' | 'late';
  /** Below 0 is late: -7 is seven days late. */
  daysLeft: number;
}
export interface Page {
  id: string;
  title: string;
  oneLine: string;
  /** Markdown source, as stored: never HTML. */
  body: string;
  place: Place;
  /** The place's own name: the team's or the company's. */
  placeName: string;
  owner: PagePerson | null;
  source: { name: string; link: string | null; date: Day | null } | null;
  checked: Day;
  review: Review | null;
  version: number;
  updatedAt: Instant;
  /** Who saved the newest version (the other side of a conflict). */
  updatedBy: PagePerson | null;
  /** The newest version's number, time and writer; the contract has no older versions to read yet. */
  lastChange: { version: number; at: Instant; by: PagePerson | null; selfApproved: boolean } | null;
  /** Which page links in `body` open a page. Only these are links; the browser never looks a title up. */
  links: PageLink[];
  linkedFrom: LinkedFrom[];
  linkedFromMore: boolean;
  disagreements: Disagreement[];
  /** What the server says the person may do; the server decides again on every write. */
  can: { edit: boolean; propose: boolean; decide: boolean; check: boolean };
  /** A list or a text was longer than we show and was cut: the screen says so. */
  truncated: boolean;
}

// Set-up (API.md 13). What the browser is sent: only what the three set-up screens draw. The core's own words for a question (`title`),
// the time it last saw the connection and the first pages are not passed on; the questions' words are ours, keyed on `key`.
export type SetupState = 'not_connected' | 'connected' | 'asking' | 'paused' | 'ready_to_check' | 'done';
export type QuestionKey = 'name_voice' | 'work_team' | 'off_plate' | 'never' | 'hours_brief' | 'working_on';
export interface SetupQuestion {
  /** 1 to 6, in this order. */
  n: number;
  key: QuestionKey;
  state: 'answered' | 'asking' | 'not_yet';
  /** The person's words as the assistant saved them: untrusted plain text. */
  answer: string | null;
  answeredAt: Instant | null;
}
export interface SetupStatus {
  state: SetupState;
  connection: { connected: boolean; since: Instant | null; signedInAs: string | null };
  /** `lines` are terminal lines, in the order to run them, exactly as the core sent them (never built here, never cut: a line that is too long is a wrong shape). */
  connect: { mcpUrl: string; lines: string[] };
  sources: { kind: SourceKind; on: boolean }[];
  questions: SetupQuestion[];
  answered: number;
  total: number;
  currentQuestion: number | null;
  quietMinutes: number;
  missingRequired: QuestionKey[];
  done: boolean;
  /** When set-up was saved; null before. */
  doneAt: Instant | null;
  /** The Mine pages written at the end of set-up (API.md 13: page references). Only what the Saved screen draws: the page and its name. */
  firstPages: { id: string; title: string }[];
  /** The morning brief: its time (HH:MM, the person's own zone; null when the core does not say) and whether the first one is being made or has arrived. */
  brief: { time: string | null; first: 'none' | 'making' | 'arrived' };
  /** An answer was longer than we show and was cut: the screen says so. */
  truncated: boolean;
}

/** One result of GET /api/search (docs/API.md 9, as src/rest-search.ts sends it). */
export interface SearchHit {
  id: string;
  title: string;
  place: Place;
  placeName: string;
  owner: PagePerson | null;
  checked: Day | null;
  review: Review | null;
  /** The best sentence, plain text, with `marks` as [start, end) in UTF-16 units. The marks are not trusted: lib/marks.ts clamps them. */
  snippet: { text: string; marks: [number, number][] };
  /** Pages in another place with the same title or name. */
  disagrees: { id: string; title: string; place: Place; placeName: string }[];
}
export interface SearchResult {
  q: string;
  /** For the words, whatever the place filter says. */
  counts: { all: number; mine: number; team: number; company: number };
  items: SearchHit[];
  nextCursor: string | null;
}

/** One row of a place's list (docs/API.md 6.2, 8.3). */
export interface PlaceRow {
  id: string;
  title: string;
  oneLine: string;
  section: string | null;
  owner: PagePerson | null;
  checked: Day;
  review: Review | null;
}
/** GET /api/places/:id (docs/API.md 10) for a team or the company. `name` is the team's own name, or the company's. */
export interface PlaceInfo {
  kind: 'team' | 'company';
  name: string;
  pageTotal: number;
  counts: { all: number; due: number; yours: number };
  /** The section names in use, for the new-page form. */
  sections: string[];
  curators: PagePerson[];
  can: { addPage: boolean; suggestPage: boolean };
}
/** GET /api/places/:id/pages (docs/API.md 8.3): counts ignore the filters; `total` is for the filters in force. */
export interface PlacePages {
  counts: { all: number; due: number; yours: number };
  total: number;
  sections: { name: string | null; total: number }[];
  items: PlaceRow[];
  nextCursor: string | null;
  /** The list was longer than the app reads in one go: set by the load, never by the core. */
  capped: boolean;
}
