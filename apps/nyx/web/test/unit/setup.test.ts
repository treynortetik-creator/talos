import { describe, expect, it } from 'vitest';
import { CONNECT_WAIT_MS, QUIET_MINUTES, backFrom, savedReady, canSave, coreStep, doneView, connectedAt, missingNote, moveFrom, questionRows, quietNote, readbackRows, sourceRows, stepFor } from '#lib/setup.ts';
import type { SetupStatus } from '#lib/server/types.ts';
import { parseSetupStatus } from '#lib/server/validate.ts';
import { SETUP } from '../mock/fixtures.ts';

const Z = 'Asia/Tokyo';
const plain = (t: string | null | undefined): string | undefined => t?.replace(/ /g, ' ') ?? undefined;
const status = (name: string, over: Partial<SetupStatus> = {}): SetupStatus => ({ ...parseSetupStatus(JSON.parse(JSON.stringify(SETUP[name]))), ...over });

describe('what your Claude can read', () => {
  it('is drawn in the order of the screen, with On or Off from the core, whatever order the core gave', () => {
    expect(sourceRows(status('connected'))).toEqual([
      { kind: 'mail', label: 'Mail', on: true },
      { kind: 'calendar', label: 'Calendar', on: true },
      { kind: 'files', label: 'Files', on: true },
      { kind: 'chat', label: 'Chat messages', on: false },
      { kind: 'meetings', label: 'Meetings', on: false },
    ]);
  });
  it('leaves out what has not been reported (nothing is guessed "Off"), and everything before anything is', () => {
    expect(sourceRows(status('nosources'))).toEqual([]);
    expect(sourceRows(status('connected', { sources: [{ kind: 'meetings', on: true }] }))).toEqual([{ kind: 'meetings', label: 'Meetings', on: true }]);
  });
  it('says when Claude was connected, in the person\'s zone', () => {
    expect(plain(connectedAt(status('connected'), Z, '2026-12-08T04:00:00Z'))).toBe('9:02 AM');
    // from another day: with its date (and its year when it is not this one)
    expect(plain(connectedAt(status('connected'), Z, '2026-12-10T04:00:00Z'))).toBe('Dec 8, 9:02 AM');
    expect(plain(connectedAt(status('connected'), Z, '2027-01-02T04:00:00Z'))).toBe('Dec 8, 2026, 9:02 AM');
    expect(connectedAt(status('connected', { connection: { connected: true, since: null, signedInAs: null } }), Z)).toBeNull();
  });
});

describe('the six questions', () => {
  it('are in our words, by key, not the core\'s; none answered reads "Not yet" six times', () => {
    const rows = questionRows(status('connected'), Z);
    expect(rows.map((r) => r.title)).toEqual([
      'What to call your Claude, and how it should talk',
      'What you really do, and who is on your team',
      'What to take off your plate',
      'What it must never do',
      'Your hours, and when you want the brief',
      'Three things you are working on',
    ]);
    expect(rows.map((r) => r.line)).toEqual(Array(6).fill('Not yet'));
    expect(rows.map((r) => r.n)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(rows.some((r) => r.done)).toBe(false);
  });
  it('say when each was answered, which one Claude is asking, and which are not yet', () => {
    const rows = questionRows(status('asking3'), Z);
    expect(rows.map((r) => plain(r.line))).toEqual(['Answered 9:05 AM', 'Answered 9:07 AM', 'Answered 9:08 AM', 'Claude is asking this now', 'Not yet', 'Not yet']);
    expect(rows.map((r) => r.done)).toEqual([true, true, true, false, false, false]);
  });
  it('an answer with no time says only that it is answered', () => {
    const s = status('asking3');
    s.questions[0] = { ...s.questions[0]!, answeredAt: null };
    expect(questionRows(s, Z)[0]?.line).toBe('Answered');
  });
});

describe('nothing new for 10 minutes', () => {
  it('is said when the core says paused, or when 10 minutes or more have gone by while asking', () => {
    expect(QUIET_MINUTES).toBe(10);
    expect(quietNote(status('paused3'))).toEqual({ title: 'Nothing new for 10 minutes', body: 'Your 3 answers are kept. Go back to that chat with Claude and say "carry on with Nyx".' });
    expect(quietNote(status('asking3', { quietMinutes: 10 }))?.title).toBe('Nothing new for 10 minutes');
    expect(quietNote(status('asking3', { quietMinutes: 9 }))).toBeNull();
    expect(quietNote(status('asking3'))).toBeNull();
    expect(quietNote(status('paused3', { quietMinutes: 0 }))?.title).toBe('Nothing new for 10 minutes');
  });
  it('counts the answers kept, and says nothing about a count that would read wrong', () => {
    expect(quietNote(status('paused1'))?.body).toBe('Your answer is kept. Go back to that chat with Claude and say "carry on with Nyx".');
    expect(quietNote(status('paused0'))?.body).toBe('Go back to that chat with Claude and say "carry on with Nyx".');
  });
  it('is never said once the six are answered, or set-up is done, whatever the clock says', () => {
    expect(quietNote(status('ready', { quietMinutes: 40 }))).toBeNull();
    expect(quietNote(status('done', { quietMinutes: 40 }))).toBeNull();
    expect(quietNote(status('connected', { quietMinutes: 40 }))).toBeNull();
  });
});

describe('the read-back', () => {
  it('has the six rows, with the person\'s words, and for each the line that asks Claude to change it', () => {
    const rows = readbackRows(status('ready'));
    expect(rows.map((r) => r.label)).toEqual(['Name and voice', 'Your work', 'Off your plate', 'Never', 'Hours and brief', 'Working on now']);
    expect(rows.map((r) => r.answer)).toEqual(status('ready').questions.map((q) => q.answer));
    expect(rows.map((r) => r.request)).toEqual([
      'Change my Nyx answer about Name and voice.',
      'Change my Nyx answer about Your work.',
      'Change my Nyx answer about Off your plate.',
      'Change my Nyx answer about Never.',
      'Change my Nyx answer about Hours and brief.',
      'Change my Nyx answer about Working on now.',
    ]);
    expect(rows.map((r) => r.action)).toEqual(Array(6).fill('Fix'));
  });
  it('says what is always on, under Never and nowhere else', () => {
    const rows = readbackRows(status('ready'));
    expect(rows.map((r) => r.always !== null)).toEqual([false, false, false, true, false, false]);
    expect(rows[3]?.always).toBe("Always on: never send anything as you that you haven't seen, never touch passwords or sign-ins, never delete what can't be brought back.");
  });
  it('a row with nothing said reads "You haven\'t said yet." and offers to add, not to fix; so does one of only spaces', () => {
    const rows = readbackRows(status('missing'));
    expect(rows[3]).toMatchObject({ label: 'Never', answer: null, action: 'Add' });
    expect(rows.filter((r) => r.action === 'Add')).toHaveLength(1);
    const s = status('ready');
    s.questions[0] = { ...s.questions[0]!, answer: '   \n ' };
    expect(readbackRows(s)[0]).toMatchObject({ answer: null, action: 'Add' });
  });
  it('a question the core calls answered but whose answer is null (or empty) is "You haven\'t said yet." with Add too: nothing is drawn from a null', () => {
    const s = status('ready');
    s.questions[2] = { ...s.questions[2]!, state: 'answered', answer: null };
    s.questions[4] = { ...s.questions[4]!, state: 'answered', answer: '' };
    const rows = readbackRows(s);
    expect([rows[2], rows[4]]).toMatchObject([{ answer: null, action: 'Add' }, { answer: null, action: 'Add' }]);
    expect(rows.filter((r) => r.action === 'Add')).toHaveLength(2);
    expect(questionRows(s, Z)[2]).toMatchObject({ done: true });
  });
  it('says "One answer is missing" while the core says what it must never do is, and not otherwise', () => {
    expect(missingNote(status('missing'))).toEqual({ title: 'One answer is missing', body: 'Say at least one thing your Claude must never do. Then you can save.' });
    expect(missingNote(status('ready'))).toBeNull();
    expect(missingNote(status('asking3'))).not.toBeNull(); // the core says never is missing here too
  });
  it('can be saved only when all six are answered and nothing is missing', () => {
    expect(canSave(status('ready'))).toBe(true);
    expect(canSave(status('missing'))).toBe(false);
    expect(canSave(status('asking3'))).toBe(false);
    expect(canSave(status('ready', { missingRequired: ['never'] }))).toBe(false);
    expect(canSave(status('ready', { answered: 5 }))).toBe(false);
  });
});

describe('moving on by itself', () => {
  it('Questions moves to Check when the six are answered (or it is done), and not before', () => {
    expect(moveFrom('questions', status('ready'))).toBe('/setup/check');
    expect(moveFrom('questions', status('done'))).toBe('/setup/check');
    for (const n of ['notconnected', 'connected', 'asking3', 'paused3']) expect(moveFrom('questions', status(n)), n).toBeNull();
    expect(moveFrom('questions', status('missing'))).toBe('/setup/check');
  });
  it('Check moves on only when set-up is done: to Mine (there is no page after it in this version)', () => {
    expect(moveFrom('check', status('done'))).toBe('/setup/done'); // (the Saved screen, not straight to Mine)
    for (const n of ['connected', 'asking3', 'ready', 'missing']) expect(moveFrom('check', status(n)), n).toBeNull(); // (the earlier ones are sent back by the load: backFrom)
  });
  it('Connect has no move: it changes what it shows, in place', () => {
    expect(moveFrom('connect', status('done'))).toBeNull();
    expect(moveFrom('connect', status('connected'))).toBeNull();
  });
  it('the connect failure waits 2 minutes after a copy', () => {
    expect(CONNECT_WAIT_MS).toBe(120_000);
  });
});

describe('the step /setup goes to', () => {
  it('is Connect until Claude is connected, Questions while answering, Check at six answers, and Mine once it is done', () => {
    expect(stepFor(status('notconnected'))).toBe('/setup/connect');
    for (const n of ['connected', 'nosources', 'asking3', 'asking1', 'paused3']) expect(stepFor(status(n)), n).toBe('/setup/questions');
    for (const n of ['ready', 'missing']) expect(stepFor(status(n)), n).toBe('/setup/check');
    expect(stepFor(status('done'))).toBe('/');
  });
  it('trusts the connection first: no connection is Connect whatever else the core says', () => {
    expect(stepFor(status('asking3', { connection: { connected: false, since: null, signedInAs: null } }))).toBe('/setup/connect');
  });
});

describe('a screen that is later than the core\'s step sends the person back to the core\'s step', () => {
  it('says the core\'s step', () => {
    expect(['notconnected', 'connected', 'asking3', 'paused3', 'ready', 'missing', 'done'].map((n) => coreStep(status(n)))).toEqual(['connect', 'questions', 'questions', 'questions', 'check', 'check', 'done']);
    expect(coreStep(status('asking3', { connection: { connected: false, since: null, signedInAs: null } }))).toBe('connect');
  });
  it('Check with three answers goes to Questions; Questions before Claude is connected goes to Connect; Saved before it is saved goes to the core\'s step', () => {
    expect(backFrom('check', status('asking3'))).toBe('/setup/questions');
    expect(backFrom('check', status('connected'))).toBe('/setup/questions');
    expect(backFrom('check', status('notconnected'))).toBe('/setup/connect');
    expect(backFrom('questions', status('notconnected'))).toBe('/setup/connect');
    expect(backFrom('done', status('ready'))).toBe('/setup/check');
    expect(backFrom('done', status('asking3'))).toBe('/setup/questions');
    expect(backFrom('done', status('notconnected'))).toBe('/setup/connect');
  });
  it('a screen at or before the core\'s step stays where it is (the moves forward are moveFrom\'s)', () => {
    for (const n of ['notconnected', 'connected', 'asking3', 'ready', 'done']) expect(backFrom('connect', status(n)), n).toBeNull();
    expect(backFrom('questions', status('asking3'))).toBeNull();
    expect(backFrom('questions', status('ready'))).toBeNull();
    expect(backFrom('check', status('ready'))).toBeNull();
    expect(backFrom('check', status('missing'))).toBeNull();
    expect(backFrom('check', status('done'))).toBeNull();
    expect(backFrom('done', status('done'))).toBeNull();
  });
});

describe('the Saved screen', () => {
  it('says when it was made, lists the first pages (a link only for a page id) and tells the brief in the spec words, the first one being made only while the core says so', () => {
    const v = doneView(status('done'), Z);
    expect(plain(v.madeFrom)).toBe('Made from your answers, December 8 at 9:20 AM');
    expect(v.pages.map((p) => [p.title, p.href])).toEqual([['How to work with me', '/page/00000000-0000-4000-8000-000000000031'], ['My work', '/page/00000000-0000-4000-8000-000000000032'], ['My open items', '/page/00000000-0000-4000-8000-000000000033']]);
    expect(plain(v.brief)).toBe('Workdays at 6:37 AM, your local time, starting tomorrow. Your first one is being made now and takes about three minutes.');
    expect(plain(doneView(status('donearrived'), Z).brief)).toBe('Workdays at 6:37 AM, your local time, starting tomorrow.');
  });
  it('draws only what the core said: no pages and no time is no section', () => {
    const v = doneView(status('donebare'), Z);
    expect(v.pages).toEqual([]);
    expect(v.brief).toBeNull();
    expect(doneView(status('donebare', { doneAt: null }), Z).madeFrom).toBeNull();
  });
  it('a page id that is not an id is a title and no link', () => {
    expect(doneView(status('donehostile'), Z).pages.map((p) => p.href)).toEqual(['/page/00000000-0000-4000-8000-000000000031', null, '/page/00000000-0000-4000-8000-000000000033']);
  });
});

describe('the Saved screen is only drawn for what the core really said', () => {
  it('needs done, when it was done, and the pages it wrote (with the titles it sent)', () => {
    expect(savedReady(status('done'))).toBe(true);
    expect(savedReady(status('donearrived'))).toBe(true);
    expect(savedReady(status('donebare'))).toBe(false); // done, no pages
    expect(savedReady(status('done', { doneAt: null }))).toBe(false);
    expect(savedReady(status('done', { firstPages: [] }))).toBe(false);
    for (const n of ['ready', 'missing', 'asking3', 'connected', 'notconnected']) expect(savedReady(status(n)), n).toBe(false);
  });
});
