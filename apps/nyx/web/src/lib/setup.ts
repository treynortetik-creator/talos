// What the three set-up screens show, worked out from what the core sent, so the rules can be tested. Words are in words.ts.
import { dayOf, formatDayShort, formatMonthDay, formatTime, formatTimeHM } from './dates.ts';
import { pageHref } from './links.ts';
import type { QuestionKey, SetupStatus, SourceKind } from './server/types.ts';
import { W } from './words.ts';

/** After a copy on the first screen, this long without a connection says "That didn't connect". */
export const CONNECT_WAIT_MS = 120_000;
/** "Nothing new for 10 minutes" (my choice, spec section 8). */
export const QUIET_MINUTES = 10;

const SOURCE_ORDER: SourceKind[] = ['mail', 'calendar', 'files', 'chat', 'meetings'];

/** What your Claude can read: in the order of the screen, only what the core has reported (nothing is guessed "Off"). */
export function sourceRows(s: SetupStatus): { kind: SourceKind; label: string; on: boolean }[] {
  const on = new Map(s.sources.map((x) => [x.kind, x.on]));
  return SOURCE_ORDER.filter((k) => on.has(k)).map((kind) => ({ kind, label: W.sourceName(kind), on: on.get(kind) === true }));
}

export interface DoneView {
  /** "Made from your answers, December 1 at 9:14 AM"; null when the core did not say when. */
  madeFrom: string | null;
  /** The first pages, each a link only when its id is a page id. */
  pages: { id: string; title: string; href: string | null }[];
  /** "Workdays at 6:37 AM, ..."; null when the core does not say the time. */
  brief: string | null;
}

/** The Saved screen, from what the core said at the end of set-up. */
export function doneView(s: SetupStatus, zone: string): DoneView {
  const d = W.setup.done;
  return {
    madeFrom: s.doneAt ? d.madeFrom(`${formatMonthDay(dayOf(s.doneAt, zone))} at ${formatTime(s.doneAt, zone)}`) : null,
    pages: s.firstPages.map((p) => ({ id: p.id, title: W.titleOf(p.title), href: pageHref(p.id) })),
    brief: s.brief.time ? d.briefLine(formatTimeHM(s.brief.time), s.brief.first === 'making') : null,
  };
}

/** The Saved screen is drawn only for what the core really said: done, when it was done, and the pages it wrote. Anything less is "set-up isn't ready here". */
export const savedReady = (s: SetupStatus): boolean => s.state === 'done' && s.doneAt !== null && s.firstPages.length > 0;

/** The time Claude first connected: the time alone when that was today, else with its date (it can be days old). */
export function connectedAt(s: SetupStatus, zone: string, now: string = new Date().toISOString()): string | null {
  const since = s.connection.since;
  if (!since) return null;
  const day = dayOf(since, zone);
  const today = dayOf(now, zone);
  return day === today ? formatTime(since, zone) : `${formatDayShort(day, today)}, ${formatTime(since, zone)}`;
}

export interface QuestionRow { n: number; key: QuestionKey; title: string; line: string; done: boolean }

/** The six questions in our words (by key, never the core's title), each with its state. */
export function questionRows(s: SetupStatus, zone: string): QuestionRow[] {
  const q = W.setup.questions;
  return s.questions.map((x) => ({
    n: x.n,
    key: x.key,
    title: q.titles[x.key],
    done: x.state === 'answered',
    line: x.state === 'answered' ? q.answered(x.answeredAt ? formatTime(x.answeredAt, zone) : null) : x.state === 'asking' ? q.asking : q.notYet,
  }));
}

/** "Nothing new for 10 minutes": when the core says paused, or 10 minutes or more have passed while it is asking. Never once the six are answered. */
export function quietNote(s: SetupStatus): { title: string; body: string } | null {
  if (s.state !== 'paused' && !(s.state === 'asking' && s.quietMinutes >= QUIET_MINUTES)) return null;
  return { title: W.setup.questions.quietTitle, body: W.setup.questions.quietBody(s.answered) };
}

export interface ReadbackRow { key: QuestionKey; label: string; answer: string | null; action: string; request: string; always: string | null }

/** The read-back: what was understood, a row each. A row with nothing in it (or only spaces) is "You haven't said yet." with Add in place of Fix. */
export function readbackRows(s: SetupStatus): ReadbackRow[] {
  const c = W.setup.check;
  return s.questions.map((q) => {
    const answer = q.answer && q.answer.trim() ? q.answer : null;
    return {
      key: q.key,
      label: c.rows[q.key],
      answer,
      action: answer ? c.fix : c.add,
      request: c.fixRequest(c.rows[q.key]),
      always: q.key === 'never' ? c.alwaysOn : null,
    };
  });
}

export const missingNote = (s: SetupStatus): { title: string; body: string } | null =>
  s.missingRequired.includes('never') ? { title: W.setup.check.missingTitle, body: W.setup.check.missingBody } : null;

/** Saving is possible only with all six answered and nothing the core calls missing. (There is no write call: this decides whether the button that copies the request is on.) */
export const canSave = (s: SetupStatus): boolean => s.answered === s.total && s.missingRequired.length === 0;

export type Step = 'connect' | 'questions' | 'check' | 'done';
const ORDER: Step[] = ['connect', 'questions', 'check', 'done'];

/** The step the core's answer puts the person on. */
export function coreStep(s: SetupStatus): Step {
  if (!s.connection.connected) return 'connect';
  return s.state === 'done' ? 'done' : s.state === 'ready_to_check' ? 'check' : 'questions';
}

/** Where a screen goes by itself, when the core's answer says it is time: Questions at six answers, Check when it is done (then the Saved screen). Connect changes in place. */
export function moveFrom(step: 'connect' | 'questions' | 'check', s: SetupStatus): string | null {
  if (step === 'questions') return s.state === 'ready_to_check' || s.state === 'done' ? '/setup/check' : null;
  if (step === 'check') return s.state === 'done' ? '/setup/done' : null;
  return null;
}

/** When the core's step is earlier than this screen (Check with three answers, Saved before it is saved), where the person goes instead: the step the core says. */
export function backFrom(step: Step, s: SetupStatus): string | null {
  return ORDER.indexOf(coreStep(s)) < ORDER.indexOf(step) ? stepFor(s) : null;
}

/** Where `/setup` goes: Connect until Claude is connected, then Questions while answering, Check at six answers, and Mine once it is done. */
export function stepFor(s: SetupStatus): string {
  if (!s.connection.connected) return '/setup/connect';
  if (s.state === 'done') return '/';
  return s.state === 'ready_to_check' ? '/setup/check' : '/setup/questions';
}
