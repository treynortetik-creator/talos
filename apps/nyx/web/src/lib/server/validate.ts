// The core is another program: what it sends is checked by hand before the app reads it. A wrong shape never reaches a screen
// (and never leaves a screen loading forever): it becomes `failed`, and only the name of the field is logged, never its value.
// Each parser also rebuilds the object from known fields only, so nothing the core adds on its own is sent on to the browser.
// Too much of something is not a wrong shape: a list or a text that is longer than we show is cut, and the screen says so (`truncated`).
import { isClock, isDay, isInstant, isZone } from '../dates.ts';
import type {
  ApiBrief, Brief, BriefPart, BriefPartName, BriefSource, BriefStatus, Disagreement, LinkedFrom, Mine, OpenItem, Page, PageLink, PagePerson, Person, Place, QuestionKey, RecentPage, Review, ReviewWaiting, SetupQuestion, SetupStatus, Shell, SourceKind, Suggestion,
} from './types.ts';

export class ShapeError extends Error {
  constructor(readonly path: string) {
    super(`shape: ${path}`);
  }
}

type Rec = Record<string, unknown>;
export const bad = (path: string): never => {
  throw new ShapeError(path);
};
export const rec = (v: unknown, path: string): Rec => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : bad(path));
/** Set when a list or text was cut to its limit. One parse at a time (synchronous). */
let cut = false;
export const str = (v: unknown, path: string, max = 20_000): string => {
  if (typeof v !== 'string') return bad(path);
  if (v.length <= max) return v;
  cut = true;
  return `${v.slice(0, max - 1)}\u2026`;
};
export const id = (v: unknown, path: string): string => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : bad(path));
const bool = (v: unknown, path: string): boolean => (typeof v === 'boolean' ? v : bad(path));
export const int = (v: unknown, path: string): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e9 ? v : bad(path));
export const day = (v: unknown, path: string): string => (isDay(v) ? v : bad(path));
const instant = (v: unknown, path: string): string => (isInstant(v) ? v : bad(path));
const clock = (v: unknown, path: string): string => (isClock(v) ? v : bad(path));
export const oneOf = <T extends string>(v: unknown, set: readonly T[], path: string): T => (set.includes(v as T) ? (v as T) : bad(path));
export const nullable = <T>(v: unknown, f: (x: unknown) => T): T | null => (v === null ? null : f(v));
export const list = <T>(v: unknown, path: string, f: (x: unknown, p: string) => T, max = 2_000): T[] => {
  if (!Array.isArray(v)) return bad(path);
  if (v.length > max) cut = true;
  return v.slice(0, max).map((x, i) => f(x, `${path}[${i}]`)); // repeated ids are fine: lists are keyed by position
};

const PLACES = ['mine', 'team', 'company'] as const satisfies readonly Place[];
const KINDS = ['mail', 'calendar', 'chat', 'meetings', 'files'] as const;
const known = (v: unknown): SourceKind | null => (KINDS.includes(v as SourceKind) ? (v as SourceKind) : null);

/** `first` is the first word of the name: the app never guesses at more than that. */
export const firstWord = (name: string): string => name.trim().split(/\s+/)[0] ?? name;

/** The API's person: { id, display_name, is_me }. Only the name is kept. */
const person = (v: unknown, path: string): Person => {
  const o = rec(v, path);
  const name = str(o.display_name, `${path}.display_name`, 500);
  if (!name.trim()) bad(`${path}.display_name`);
  return { name, first: firstWord(name) };
};

/** GET /api/me, as the shell. A zone that is null (not set yet) is read in UTC; the first team in the core's order is the person's team. */
export function parseMe(v: unknown): Shell {
  const o = rec(v, 'me');
  const zone = o.time_zone === null ? 'UTC' : isZone(o.time_zone) ? (o.time_zone as string) : bad('me.time_zone');
  const teams = list(o.teams, 'me.teams', (x, p) => str(rec(x, p).name, `${p}.name`, 500), 200);
  const p = person({ display_name: o.display_name }, 'me');
  const first = list(o.teams, 'me.teams', (x, q) => ({ id: id(rec(x, q).id, `${q}.id`) }), 200)[0];
  const co = rec(o.company, 'me.company');
  return {
    person: { ...p, id: id(o.id, 'me.id') },
    company: str(co.name, 'me.company.name', 500),
    companyId: id(co.id, 'me.company.id'),
    team: teams[0] ?? '',
    teamId: first?.id ?? '',
    zone,
    zoneSet: bool(o.time_zone_set, 'me.time_zone_set'),
    reviewsWaiting: int(o.reviews_waiting, 'me.reviews_waiting'),
  };
}

const STATUSES = ['none_yet', 'not_yet', 'due', 'arrived', 'paused', 'not_a_workday'] as const satisfies readonly BriefStatus[];
const PART_KEYS: [string, BriefPartName][] = [['needs_you', 'needs'], ['today', 'today'], ['changed', 'changed'], ['due_48h', 'due']];

/** What a brief is made of, whichever endpoint sent it. `isToday` is the core's own word and only some of them say it: `brief` and `parseApiBrief` add or leave it. */
function briefBody(o: Rec, path: string): Omit<Brief, 'isToday'> {
  const run = nullable(o.run, (x) => {
    const r = rec(x, `${path}.run`);
    return { start: instant(r.started_at, `${path}.run.started_at`), end: instant(r.ended_at, `${path}.run.ended_at`) };
  });
  const sources: BriefSource[] = [];
  for (const [i, x] of (Array.isArray(o.sources) ? o.sources : bad(`${path}.sources`)).entries()) {
    const p = `${path}.sources[${i}]`;
    const s = rec(x, p);
    const kind = known(s.kind); // a kind we have no words for is dropped, not an error
    const state = oneOf(s.state, ['arrived', 'partial', 'missing'] as const, `${p}.state`);
    const readUpTo = nullable(s.read_up_to, (y) => instant(y, `${p}.read_up_to`));
    const note = nullable(s.note, (y) => str(y, `${p}.note`, 2_000));
    if (!kind) continue;
    // only the one reason we have words for; any other note is not shown
    sources.push({ kind, worked: state === 'arrived', readUpTo, reason: state === 'arrived' ? null : note === 'Signed out' ? 'signed_out' : 'other' });
  }
  const parts = rec(o.parts, `${path}.parts`);
  const items: BriefPart[] = PART_KEYS.flatMap(([key, name]) =>
    list(parts[key], `${path}.parts.${key}`, (x, p): BriefPart => {
      const q = rec(x, p);
      const kind = nullable(q.source_kind, (y) => str(y, `${p}.source_kind`, 100));
      const sender = nullable(q.sender, (y) => str(y, `${p}.sender`, 500));
      const at = nullable(q.at, (y) => instant(y, `${p}.at`));
      const link = nullable(q.link, (y) => str(y, `${p}.link`, 4_000));
      return { part: name, text: str(q.text, `${p}.text`), source: kind === null && sender === null && at === null && link === null ? null : { kind: known(kind), sender, at, link } };
    }),
  );
  return {
    date: day(o.date, `${path}.date`),
    arrivedAt: nullable(o.arrived_at, (x) => instant(x, `${path}.arrived_at`)),
    state: oneOf(o.state, ['arrived', 'partial', 'missing'] as const, `${path}.state`),
    run,
    sources,
    parts: items,
  };
}

function brief(v: unknown, path: string): Brief {
  const o = rec(v, path);
  return { ...briefBody(o, path), isToday: bool(o.is_today, `${path}.is_today`) };
}

const proposalStates = ['open', 'changes_requested', 'merged', 'rejected', 'withdrawn', 'expired'] as const;
const OUTCOME: Partial<Record<(typeof proposalStates)[number], Suggestion['state']>> = { merged: 'approved', changes_requested: 'question', rejected: 'rejected', expired: 'expired' };

const recentPage = (x: unknown, p: string): RecentPage => {
  const r = rec(x, p);
  return { id: id(r.id, `${p}.id`), title: str(r.title, `${p}.title`, 1_000), place: oneOf(rec(r.place, `${p}.place`).kind, PLACES, `${p}.place.kind`), at: instant(r.updated_at, `${p}.updated_at`) };
};

/** GET /api/start, as Mine. */
/** Before set-up the first page is only a link on the welcome card: a page the core sent in a shape we can't read leaves the link out, never the whole of Mine. */
const firstOrNull = <T>(f: () => T | null): T | null => {
  try {
    return f();
  } catch (e) {
    if (e instanceof ShapeError) return null;
    throw e;
  }
};

export function parseStart(v: unknown): Mine {
  cut = false;
  const o = rec(v, 'start');
  const now = instant(o.generated_at, 'start.generated_at');
  const setup = oneOf(rec(o.setup, 'start.setup').state, ['not_started', 'in_progress', 'done'] as const, 'start.setup.state');
  const due = rec(o.brief_due, 'start.brief_due');
  const status = oneOf(due.status, STATUSES, 'start.brief_due.status');
  if (setup === 'not_started') {
    const reading = list(o.reading, 'start.reading', (x, p) => {
      const r = rec(x, p);
      const pl = rec(r.place, `${p}.place`);
      return { kind: oneOf(pl.kind, PLACES, `${p}.place.kind`), name: str(pl.name, `${p}.place.name`, 500), pages: int(r.page_count, `${p}.page_count`) };
    });
    const of = (kind: string) => {
      const r = reading.find((x) => x.kind === kind);
      return r ? { name: r.name, pages: r.pages } : null;
    };
    return {
      setUp: false,
      now,
      welcome: {
        minePages: o.mine === undefined || o.mine === null ? null : int(rec(o.mine, 'start.mine').page_count, 'start.mine.page_count'),
        mineFirst: firstOrNull(() => list(o.recent_pages, 'start.recent_pages', recentPage, 10)[0] ?? null),
        briefTime: nullable(due.time, (x) => clock(x, 'start.brief_due.time')),
        briefEnabled: bool(due.enabled, 'start.brief_due.enabled'),
        team: of('team'),
        company: of('company'),
      },
    };
  }
  const items = rec(o.open_items, 'start.open_items');
  return {
    setUp: true,
    now,
    status,
    hasHadBrief: bool(due.has_had_brief, 'start.brief_due.has_had_brief'),
    dueAt: nullable(due.due_at, (x) => instant(x, 'start.brief_due.due_at')),
    brief: nullable(o.latest_brief, (x) => brief(x, 'start.latest_brief')),
    openItems: list(items.items, 'start.open_items.items', (x, p): OpenItem => {
      const i = rec(x, p);
      return {
        id: id(i.id, `${p}.id`),
        text: str(i.text, `${p}.text`),
        due: nullable(i.due, (d) => day(d, `${p}.due`)),
        done: bool(i.done, `${p}.done`),
        source: i.source === null ? null : known(rec(i.source, `${p}.source`).kind),
      };
    }, 20),
    reviews: list(rec(o.reviews, 'start.reviews').items, 'start.reviews.items', (x, p): ReviewWaiting => {
      const r = rec(x, p);
      return { id: id(r.id, `${p}.id`), title: str(r.title, `${p}.title`, 1_000), suggester: person(r.proposer, `${p}.proposer`), sentAt: instant(r.created_at, `${p}.created_at`) };
    }, 5),
    suggestions: list(rec(o.suggestions, 'start.suggestions').items, 'start.suggestions.items', (x, p) => {
      const s = rec(x, p);
      const state = oneOf(s.state, proposalStates, `${p}.state`);
      const reviewer = nullable(s.reviewer, (y) => person(y, `${p}.reviewer`));
      const decidedBy = nullable(s.decided_by, (y) => person(y, `${p}.decided_by`));
      const decidedAt = nullable(s.decided_at, (y) => instant(y, `${p}.decided_at`));
      const expiresAt = instant(s.expires_at, `${p}.expires_at`);
      const note = nullable(s.note, (y) => str(y, `${p}.note`, 2_000));
      const outcome = OUTCOME[state];
      const by = outcome === 'expired' ? reviewer : decidedBy ?? (outcome === 'question' ? reviewer : null);
      const on = outcome === 'expired' ? expiresAt : decidedAt;
      // open and withdrawn are not outcomes; an outcome with no one who decided, or no time, cannot be worded
      if (!outcome || on === null || (outcome !== 'expired' && by === null)) return null;
      return {
        id: id(s.id, `${p}.id`),
        pageId: nullable(s.page, (y) => id(rec(y, `${p}.page`).id, `${p}.page.id`)),
        title: str(s.title, `${p}.title`, 1_000),
        state: outcome,
        answer: outcome === 'approved' || outcome === 'expired' ? null : note,
        by,
        on,
      } satisfies Suggestion;
    }, 10).filter((s): s is Suggestion => s !== null),
    recent: list(o.recent_pages, 'start.recent_pages', recentPage, 10),
    truncated: cut,
  };
}

/** The API's person on a page: { id, display_name, is_me }. */
export const pagePerson = (v: unknown, path: string): PagePerson => {
  const o = rec(v, path);
  return { ...person(v, path), me: bool(o.is_me, `${path}.is_me`) };
};
export const placeOf = (v: unknown, path: string): { kind: Place; name: string } => {
  const o = rec(v, path);
  return { kind: oneOf(o.kind, PLACES, `${path}.kind`), name: str(o.name, `${path}.name`, 500) };
};

/** GET /api/pages/:id (docs/API.md 6.3), as a page. Its `links` are the server's own work: which page links in the text open a page (the browser never looks a title up). */
export function parsePage(v: unknown): Page {
  cut = false;
  return readPage(v, 'page');
}

/** A review date: { by, status, days_left } (below 0 is late). On a page and on a search result. */
export function readReview(x: unknown, path: string): Review {
  const r = rec(x, path);
  const left = r.days_left;
  return { by: day(r.by, `${path}.by`), status: oneOf(r.status, ['ok', 'due_soon', 'late'] as const, `${path}.status`), daysLeft: typeof left === 'number' && Number.isInteger(left) && Math.abs(left) < 1e6 ? left : bad(`${path}.days_left`) };
}

function readPage(v: unknown, path: string): Page {
  const o = rec(v, path);
  const can = rec(o.can, `${path}.can`);
  const place = placeOf(o.place, `${path}.place`);
  const lc = nullable(o.last_change, (x) => {
    const c = rec(x, `${path}.last_change`);
    return { version: int(c.version, `${path}.last_change.version`), at: instant(c.at, `${path}.last_change.at`), by: nullable(c.by, (b) => pagePerson(b, `${path}.last_change.by`)), selfApproved: bool(c.self_approved, `${path}.last_change.self_approved`) };
  });
  return {
    id: id(o.id, `${path}.id`),
    title: str(o.title, `${path}.title`, 200),
    oneLine: str(o.one_line, `${path}.one_line`, 500),
    // a body longer than we read (the renderer's limit is 1,000,000) is passed on a little over it, so the page ends with its visible cut line
    body: typeof o.body === 'string' ? o.body.slice(0, 1_000_001) : bad(`${path}.body`),
    place: place.kind,
    placeName: place.name,
    owner: nullable(o.owner, (x) => pagePerson(x, `${path}.owner`)),
    source: nullable(o.source, (x) => {
      const s = rec(x, `${path}.source`);
      return { name: str(s.text, `${path}.source.text`, 1_000), link: nullable(s.link, (l) => str(l, `${path}.source.link`, 4_000)), date: nullable(s.date, (d) => day(d, `${path}.source.date`)) };
    }),
    checked: day(o.checked_date, `${path}.checked_date`),
    review: nullable(o.review, (x) => readReview(x, `${path}.review`)),
    version: int(o.version, `${path}.version`),
    updatedAt: instant(o.updated_at, `${path}.updated_at`),
    updatedBy: nullable(o.updated_by, (x) => pagePerson(x, `${path}.updated_by`)),
    lastChange: lc,
    links: list(o.links, `${path}.links`, (x, p): PageLink => {
      const l = rec(x, p);
      return { raw: str(l.raw, `${p}.raw`, 1_000), id: id(l.id, `${p}.id`) };
    }, 1_000),
    linkedFrom: list(o.linked_from, `${path}.linked_from`, (x, p): LinkedFrom => {
      const r = rec(x, p);
      const pl = placeOf(r.place, `${p}.place`);
      return { id: id(r.id, `${p}.id`), title: str(r.title, `${p}.title`, 1_000), place: pl.kind, placeName: pl.name };
    }, 500),
    linkedFromMore: bool(o.linked_from_more, `${path}.linked_from_more`),
    disagreements: list(o.disagreements, `${path}.disagreements`, (x, p): Disagreement => {
      const d = rec(x, p);
      const other = rec(d.page, `${p}.page`);
      const pl = placeOf(other.place, `${p}.page.place`);
      return {
        id: id(other.id, `${p}.page.id`),
        title: str(other.title, `${p}.page.title`, 1_000),
        place: pl.kind,
        placeName: pl.name,
        owner: nullable(other.owner, (x2) => person(x2, `${p}.page.owner`)),
        oneLine: str(d.one_line, `${p}.one_line`, 2_000),
        sourceDate: nullable(d.source_date, (y) => day(y, `${p}.source_date`)),
        checked: day(d.checked_date, `${p}.checked_date`),
      };
    }, 50),
    // a rule page is read-only over REST (docs/API.md 8.4), whatever it says
    can: { edit: o.kind !== 'rule' && bool(can.edit, `${path}.can.edit`), propose: bool(can.propose, `${path}.can.propose`), decide: bool(can.decide, `${path}.can.decide`), check: bool(can.check, `${path}.can.check`) },
    truncated: cut,
  };
}

// Set-up (API.md 13). Only the fields the screens draw are kept.
export const QUESTION_KEYS: readonly QuestionKey[] = ['name_voice', 'work_team', 'off_plate', 'never', 'hours_brief', 'working_on'];
/** A line the person will paste into a terminal: nothing is ever cut or cleaned, so a line that cannot be shown whole is refused. No control or format character (a new line, a bidi mark) may hide in it. */
const COMMAND_MAX = 2_000;
const LINES_MAX = 20;
const command = (v: unknown, path: string): string => (typeof v === 'string' && v.length > 0 && v.length <= COMMAND_MAX && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v) ? v : bad(path));

/** The address pasted into Claude's connectors: a web address, https only. */
const address = (v: unknown, path: string): string => (typeof v === 'string' && v.startsWith('https://') ? command(v, path) : bad(path));

export function parseSetupStatus(v: unknown): SetupStatus {
  cut = false;
  const o = rec(v, 'setup');
  const c = rec(o.connection, 'setup.connection');
  const connect = rec(o.connect, 'setup.connect');
  if (!Array.isArray(connect.lines) || connect.lines.length < 1 || connect.lines.length > LINES_MAX) bad('setup.connect.lines');
  const lines = (connect.lines as unknown[]).map((l, i) => command(l, `setup.connect.lines[${i}]`));
  if (!Array.isArray(o.questions) || o.questions.length !== QUESTION_KEYS.length) bad('setup.questions');
  const questions = (o.questions as unknown[]).map((x, i): SetupQuestion => {
    const p = `setup.questions[${i}]`;
    const q = rec(x, p);
    if (q.n !== i + 1) bad(`${p}.n`);
    if (q.key !== QUESTION_KEYS[i]) bad(`${p}.key`);
    return {
      n: i + 1,
      key: QUESTION_KEYS[i] as QuestionKey,
      state: oneOf(q.state, ['answered', 'asking', 'not_yet'] as const, `${p}.state`),
      answer: nullable(q.answer, (a) => str(a, `${p}.answer`, 4_000)),
      answeredAt: nullable(q.answered_at, (a) => instant(a, `${p}.answered_at`)),
    };
  });
  const answered = int(o.answered, 'setup.answered');
  if (answered > QUESTION_KEYS.length) bad('setup.answered');
  if (o.total !== QUESTION_KEYS.length) bad('setup.total');
  return {
    state: oneOf(o.state, ['not_connected', 'connected', 'asking', 'paused', 'ready_to_check', 'done'] as const, 'setup.state'),
    connection: {
      connected: bool(c.connected, 'setup.connection.connected'),
      since: nullable(c.since, (x) => instant(x, 'setup.connection.since')),
      signedInAs: nullable(c.signed_in_as, (x) => str(x, 'setup.connection.signed_in_as', 500)),
    },
    connect: { mcpUrl: address(connect.mcp_url, 'setup.connect.mcp_url'), lines },
    sources: list(o.sources, 'setup.sources', (x, p) => {
      const s = rec(x, p);
      return { kind: oneOf(s.kind, KINDS, `${p}.kind`), on: bool(s.on, `${p}.on`) };
    }, 20),
    questions,
    answered,
    total: QUESTION_KEYS.length,
    currentQuestion: nullable(o.current_question, (x) => (typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= QUESTION_KEYS.length ? x : bad('setup.current_question'))),
    quietMinutes: int(o.quiet_minutes, 'setup.quiet_minutes'),
    missingRequired: list(o.missing_required, 'setup.missing_required', (x, p) => oneOf(x, QUESTION_KEYS, p), 6),
    done: bool(o.done, 'setup.done'),
    // (what the end of set-up wrote may be left out by a core that is not finished: nothing there. Sent wrongly, it is still a wrong shape.)
    doneAt: o.done_at === undefined ? null : nullable(o.done_at, (x) => instant(x, 'setup.done_at')),
    firstPages: o.first_pages === undefined ? [] : list(o.first_pages, 'setup.first_pages', (x, p) => ({ id: id(rec(x, p).id, `${p}.id`), title: str(rec(x, p).title, `${p}.title`, 1_000) }), 10),
    brief: (() => {
      if (o.brief === undefined) return { time: null, first: 'none' as const };
      const b = rec(o.brief, 'setup.brief');
      return { time: nullable(b.time, (x) => clock(x, 'setup.brief.time')), first: oneOf(b.first, ['none', 'making', 'arrived'] as const, 'setup.brief.first') };
    })(),
    truncated: cut,
  };
}

// A brief as the core's brief endpoints send it (API.md 6.7 and 14), read into the same shape Mine's card draws, so one card draws both.
// It carries no `isToday`: the page for an earlier brief does not ask the core whether it is today's.
export function parseApiBrief(v: unknown): ApiBrief {
  cut = false;
  const body = briefBody(rec(v, 'brief'), 'brief');
  return { ...body, truncated: cut };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The list of a day's briefs (at most one): its id and the day it says it is for, or none. */
export function parseBriefDay(v: unknown): { id: string; date: string } | null {
  const o = rec(v, 'briefs');
  if (!Array.isArray(o.items)) return bad('briefs.items');
  if (o.items.length === 0) return null;
  const r = rec(o.items[0], 'briefs.items[0]');
  return { id: typeof r.id === 'string' && UUID.test(r.id) ? r.id : bad('briefs.items[0].id'), date: day(r.date, 'briefs.items[0].date') };
}

/** The answer to PUT /api/pages/:id (8.2): the page as saved, and when. */
export function parseSaved(v: unknown): { page: Page; savedAt: string } {
  const o = rec(v, 'saved');
  return { page: ((cut = false), readPage(o.page, 'saved.page')), savedAt: instant(o.saved_at, 'saved.saved_at') };
}

/** The body of a 409 (6.5): the version now and the page now. Anything that is not that is null: the caller then reloads. */
export function parseConflict(v: unknown): { version: number; page: Page } | null {
  try {
    const e = rec(rec(v, 'conflict').error, 'conflict.error');
    cut = false;
    return { version: int(e.current_version, 'conflict.error.current_version'), page: readPage(e.current, 'conflict.error.current') };
  } catch {
    return null;
  }
}

/** The key of an editor field each API field name belongs to; `other` for any we have no field for. */
export type FieldKey = 'title' | 'oneLine' | 'body' | 'sourceText' | 'sourceLink' | 'sourceDate' | 'reviewBy' | 'other';
export type FieldCode = 'required' | 'too_long' | 'bad_format';
const FIELD_KEY: Record<string, FieldKey> = { title: 'title', one_line: 'oneLine', body: 'body', source: 'sourceText', 'source.text': 'sourceText', 'source.link': 'sourceLink', 'source.date': 'sourceDate', review_by: 'reviewBy' };

/** The body of a 422 (3): which fields were refused, and why, for the fields the editor has. Codes only: the core's messages are never shown. */
export function parseFieldErrors(v: unknown): Partial<Record<FieldKey, FieldCode>> {
  const out: Partial<Record<FieldKey, FieldCode>> = {};
  try {
    const fields = rec(rec(v, 'invalid').error, 'invalid.error').fields;
    if (!Array.isArray(fields)) return out;
    for (const f of fields.slice(0, 50)) {
      const o = rec(f, 'invalid.field');
      const key = typeof o.field === 'string' ? (FIELD_KEY[o.field] ?? 'other') : 'other';
      out[key] ??= o.code === 'required' || o.code === 'too_long' ? o.code : 'bad_format';
    }
  } catch {
    // not the contract's shape: no field is named
  }
  return out;
}
