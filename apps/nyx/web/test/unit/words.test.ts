import { describe, expect, it } from 'vitest';
import { W } from '#lib/words.ts';

const plain = (t: string): string => t.replace(/\u00a0/g, ' ');

describe('words that need filling', () => {
  it('the brief', () => {
    expect(W.briefHeader('Tuesday, December 8', '6:41 AM')).toBe('Tuesday, December 8, arrived 6:41 AM');
    expect(W.notArrivedWhen('Tuesday, December 8', '6:37 AM', '7:52 AM')).toBe("Tuesday, December 8, due 6:37 AM, it's now 7:52 AM");
    expect(W.notArrivedRun('6:37 AM', '6:44 AM')).toBe("Your morning run started at 6:37 AM and ended at 6:44 AM without saving anything to Nyx. You didn't do anything wrong, and nothing was lost.");
    expect(W.makeBriefTime).toBe('Making it now takes about three minutes.');
    expect(W.readPrevious('Monday')).toBe("Read Monday's brief");
    expect(W.welcome('Tamsin')).toBe('Welcome, Tamsin');
    expect(W.liveHereBrief('6:37 AM')).toBe("What needs you, what's on today and what changed, every workday at 6:37 AM.");
    // the run is off by default: no promise of one
    expect(W.liveHereBrief(null)).toBe("What needs you, what's on today and what changed.");
    expect(W.notArrivedNote).toBe('The button copies the request. Paste it to Claude Code. If this happens two days running, check your morning run in Settings.');
    expect(W.makeBriefNote).toBe('Copies the request. Paste it to Claude Code. This version stays in your history.');
    expect(W.companyTeamLine('Acme', 'Atlas')).toBe('Acme, Atlas');
    expect(W.companyTeamLine('Acme', '')).toBe('Acme');
    expect(W.placeLine('team', '', 'Acme')).toBe('My team');
    expect(W.readableLine('Dispatch', 14)).toBe('Dispatch, 14 pages');
    expect(W.readableLine('Quillon Works', 1)).toBe('Quillon Works, 1 page');
  });

  it('sign in and choose a password', () => {
    expect(W.signIn.adminLink).toBe('Got a link from your admin? Use your username below.');
    expect(W.choosePassword.button).toBe('Save password');
    expect(W.choosePassword.title).toBe('Choose a password');
    expect(W.choosePassword.password).toBe('Choose a password');
    expect(W.choosePassword.usernameHint).toBe("This is your username. You'll sign in with it.");
    expect(W.choosePassword.errors.link_dead).toBe("This link doesn't work. It may have been cut short when it was copied, already used, or be more than 3 days old. Ask for a new one.");
  });

  it('the welcome card after an import', () => {
    expect(W.pagesFromImport(12)).toBe('12 pages from your import');
    expect(W.pagesFromImport(1)).toBe('1 page from your import');
    expect(W.welcomeBodyImported).toBe('Connect your Claude and answer its six questions there. You check the answers here, and Nyx writes your first three pages and your first brief.');
  });

  it('sources', () => {
    expect(W.source('mail', true, '6:38 AM', null)).toBe('Mail, read up to 6:38 AM');
    expect(W.source('calendar', true, null, null)).toBe('Calendar, today and tomorrow');
    expect(W.source('chat', true, '6:39 AM', null)).toBe('Chat messages, read up to 6:39 AM');
    expect(W.source('meetings', false, null, 'signed_out')).toBe('Meetings failed: signed out.');
    expect(W.source('meetings', false, null, 'other')).toBe('Meetings failed.');
    expect(W.source('meetings', true, '6:40 AM', null)).toBe('Meetings, read up to 6:40 AM');
  });

  it('where a line in the brief came from', () => {
    expect(W.partSource('mail', null, 'Mon 4:12 PM')).toBe('mail, Mon 4:12 PM');
    expect(W.partSource('chat', 'Dov Pellegrin', 'Mon 5:05 PM')).toBe('chat, Dov Pellegrin, Mon 5:05 PM');
    expect(W.partSource('chat', null, null)).toBe('chat');
  });

  it('open items', () => {
    expect(plain(W.openItemDue({ when: 'today', time: null }, { kind: 'chat', on: 'Dec 7' }))).toBe('Due today, from chat on Dec 7');
    expect(plain(W.openItemDue({ when: 'today', time: '12:00' }, { kind: 'mail', on: 'Dec 7' }))).toBe('Due today at noon, from mail on Dec 7');
    expect(plain(W.openItemDue({ when: 'Wed Dec 9', time: '15:30' }, { kind: 'meetings', on: 'Dec 7' }))).toBe('Due Wed Dec 9 at 3:30 PM, from meetings on Dec 7');
    expect(plain(W.openItemDue(null, { kind: 'chat', on: 'Dec 7' }))).toBe('From chat on Dec 7');
    // the core's items carry a date only and a source with no date, or none at all
    expect(plain(W.openItemDue({ when: 'today', time: null }, { kind: 'chat', on: null }))).toBe('Due today, from chat');
    expect(plain(W.openItemDue({ when: 'Wed Dec 9', time: null }, null))).toBe('Due Wed Dec 9');
    expect(W.openItemDue(null, null)).toBe('');
  });

  it('reviews, suggestions, recent pages', () => {
    expect(W.reviewSent('Lucinda Varga', 'yesterday')).toBe('Lucinda Varga, sent yesterday');
    expect(W.reviewSent('Dov Pellegrin', 'Dec 4')).toBe('Dov Pellegrin, sent Dec 4');
    expect(W.suggestionApproved('Odette Marsh', 'Dec 7')).toBe("By Odette Marsh on Dec 7. It's live.");
    expect(W.suggestionAnswer('Does this cover floor models?', 'Odette', 'Dec 7')).toBe('"Does this cover floor models?" Odette, Dec 7');
    expect(W.recentLine('mine', 'yesterday')).toBe('Mine, changed yesterday');
    expect(W.recentLine('team', 'Dec 4')).toBe('My team, changed Dec 4');
    expect(W.suggestionLabel.expired).toBe('Expired');
    expect(W.suggestionExpired('Odette Marsh')).toBe("Odette Marsh didn't decide within 7 days. Nothing changed.");
    expect(W.suggestionExpired(null)).toBe('Nobody decided within 7 days. Nothing changed.');
    expect(W.placeName('company')).toBe('Company');
  });

  it('the shell', () => {
    expect(W.reviewsTab(3)).toBe('Reviews 3');
    expect(W.reviewsTab(0)).toBe('Reviews');
    expect(W.companyTeamLine('Quillon Works', 'Dispatch')).toBe('Quillon Works, Dispatch');
  });

  it('a page', () => {
    expect(W.placeLine('mine', 'Dispatch', 'Quillon Works')).toBe('Mine, only you can see this');
    expect(W.placeLine('team', 'Dispatch', 'Quillon Works')).toBe('My team, Dispatch');
    expect(W.placeLine('company', 'Dispatch', 'Quillon Works')).toBe('Company, Quillon Works');
    expect(W.whoDecides('Dov Pellegrin', false)).toBe('Dov Pellegrin owns this page. The owner or a curator decides.');
    expect(W.whoDecides('Dov Pellegrin', true)).toBe('You own this page.');
    expect(W.savedAt('9:20 AM')).toBe('Saved at 9:20 AM');
    expect(W.disagreeBody('Dov Pellegrin', 'Odette Marsh', 'before you promise a customer a date')).toBe('Both stay as they are until an owner or curator decides which is right. Until then, check with Dov Pellegrin or Odette Marsh before you promise a customer a date.');
    expect(W.disagreeBody('Dov Pellegrin', 'Odette Marsh', null)).toBe('Both stay as they are until an owner or curator decides which is right. Until then, check with Dov Pellegrin or Odette Marsh before you rely on it.');
    expect(W.disagreeSources('Sep 2, 2026', 'Sep 3, 2026')).toBe('Source dated Sep 2, 2026, checked Sep 3, 2026');
    expect(W.openOther('Returns policy')).toBe('Open Returns policy');
    expect(W.listReview({ kind: 'by' })).toBeNull();
    expect(W.listReview({ kind: 'due', days: 3 })).toEqual({ text: 'Due in 3 days', tone: 'amber' });
    expect(W.listReview({ kind: 'due', days: 1 })).toEqual({ text: 'Due in 1 day', tone: 'amber' });
    expect(W.listReview({ kind: 'late', days: 2 })).toEqual({ text: '2 days late', tone: 'amber' });
    expect(W.listReview({ kind: 'due', days: 0 })).toEqual({ text: 'Due today', tone: 'amber' });
    expect(W.pageReview({ kind: 'late', days: 7 })).toEqual({ text: '7 days late', tone: 'amber' });
    expect(W.pageReview({ kind: 'late', days: 1 })).toEqual({ text: '1 day late', tone: 'amber' });
    expect(W.pageReview({ kind: 'due', days: 3 })).toEqual({ text: 'In date', tone: 'plain' });
    expect(W.pageReview({ kind: 'by' })).toEqual({ text: 'In date', tone: 'plain' });
    expect(W.relatedLine('team', 'Nov 3, 2026')).toBe('My team, checked Nov 3, 2026');
  });

  it('the editor, its discard question, its failed save and its conflict: the spec\'s own words', () => {
    const e = W.edit;
    expect([e.title, e.sub]).toEqual(['Edit this page', 'Mine, only you can see this. Your Claude reads the new version as soon as you save.']);
    expect(e.fields).toEqual({ title: 'Title', oneLine: 'One line', body: 'The page', source: 'Source', sourceLink: 'Source link', sourceDate: 'Source date', reviewBy: 'Review by' });
    expect(e.hints).toEqual({ oneLine: 'What the page is for, in one sentence.', source: 'Where this comes from.', sourceDate: 'When the source was written.', reviewBy: "We'll ask you to check it then." });
    expect([e.save, e.discard, e.keepEditing]).toEqual(['Save', 'Discard changes', 'Keep editing']);
    expect(e.notSaved).toBe('Not saved yet. Your draft is kept on this device as you type.');
    expect([e.discardTitle, e.discardBody('changes to the title', '6:41 AM')]).toEqual(['Discard your changes?', 'The changes to the title since 6:41 AM will be gone. The saved page stays as it is.']);
    expect([e.failedTitle, e.failedBody, e.tryAgain]).toEqual(["That didn't save", "Nyx couldn't be reached. Your words are still in the box below, and nothing was lost.", 'Try saving again']);
    expect([e.conflictTitle, e.conflictBody('Ben', '9:30 AM')]).toEqual(['Someone else changed this page', 'Ben saved a new version at 9:30 AM, while you were editing. Nothing you wrote is lost. Pick what to keep.']);
    expect([e.conflictSaved('9:30 AM', 'Ben'), e.conflictMine, e.both, e.keepMine, e.keepSaved, e.stays]).toEqual(['Saved at 9:30 AM by Ben', 'What you wrote', 'Put both in the page', 'Keep what I wrote', 'Keep the saved one', 'Whatever you pick, the other version stays in History.']);
  });

  it('a page: the owners a disagreement names, the last change, the foot', () => {
    expect(W.disagreeBodyOf(['Dov Pellegrin', 'Odette Marsh'])).toBe('Both stay as they are until an owner or curator decides which is right. Until then, check with Dov Pellegrin or Odette Marsh before you rely on it.');
    expect(W.disagreeBodyOf(['Odette Marsh'])).toContain('check with Odette Marsh before');
    expect(W.disagreeBodyOf([])).toContain('check with the owners before');
    expect(W.lastChange(3, 'you', false)).toBe('Version 3, saved by you');
    expect(W.lastChange(2, 'Odette Marsh', true)).toBe('Version 2, suggested and approved by Odette Marsh');
    expect(W.lastChange(1, null, false)).toBe('Version 1');
    expect(W.linkedFromTitle).toBe('Linked from');
    expect(W.disagreeChecked('Nov 17, 2026')).toBe('Checked Nov 17, 2026');
  });

  it('delete: the question, what a conflict says (nothing to pick), and a refusal', () => {
    expect([W.deleteConfirmTitle, W.deleteConfirmBody, W.keepIt, W.deletedNote]).toEqual(['Delete this page?', "It's gone from Mine now and deleted for good after 30 days.", 'Keep it', 'Deleted, 30 days then gone.']);
    expect(W.deleteConflictTitle).toBe('This page changed');
    expect(W.deleteConflictBody('Ben', '9:30 AM')).toBe("Ben saved a new version at 9:30 AM, so it wasn't deleted. Here is the page now. Delete it again if you still want to.");
    expect([W.deleteRefusedTitle, W.deleteRefusedBody]).toEqual(["That wasn't deleted", 'Nyx refused it. Nothing changed.']);
  });

  it('restore: the button, the note on the page, and what goes wrong', () => {
    expect([W.bringItBack, W.backInMine, W.restoreGone, W.restoreFailed, W.restoreAlso]).toEqual(['Bring it back', 'Back in Mine.', "That page can't come back. It may be gone for good.", "That didn't work. Try again.", 'Claude can also bring it back for 30 days.']);
  });

  it('a copy read on another day says dates, not today and yesterday', () => {
    expect(W.datedBrief('Tuesday')).toBe("Tuesday's brief");
    expect(W.datedChanged('Dec 7')).toBe('Changed since Dec 7');
    expect(W.source('calendar', true, null, null, ['Dec 8', 'Dec 9'])).toBe('Calendar, Dec 8 and Dec 9');
  });

  it('the brief button and its helper (the notes, which come after the spec)', () => {
    expect(W.makeBrief).toBe("Make today's brief now");
    expect(W.briefRequest).toBe("Make today's Nyx brief now: read my mail, calendar, chat messages and meetings since the last brief, save what's worth keeping to Mine, and write today's brief.");
    expect(W.copyNote).toBe('Copies the request. Paste it to Claude Code.');
    expect(W.copied).toBe('Copied');
    expect(W.makeBriefNote).toBe('Copies the request. Paste it to Claude Code. This version stays in your history.');
    expect(W.notArrivedNote).toBe("The button copies the request. Paste it to Claude Code. If this happens two days running, check your morning run in Settings.");
  });

  it('set-up: connect (the notes)', () => {
    const c = W.setup.connect;
    expect(W.setup.steps).toEqual(['1. Connect', '2. Questions', '3. Check']);
    expect(W.setup.finishLater).toBe('Finish later');
    expect([c.title, c.one, c.two, c.three]).toEqual(['Connect Claude Code', 'Open your terminal, paste this and press Enter.', 'Your browser opens. Sign in to Nyx and approve.', 'Open Claude Code and say Set up Nyx.']);
    expect(W.claudeCodeNote).toBe("Nyx works best in Claude Code, where your agent looks things up for you. In Claude's chat you can ask Nyx directly, but it won't look by itself.");
    expect(c.chat).toBe("Using Claude's chat instead? On some company accounts only an admin can add Nyx there. If you can: Settings, then Connectors, then Add, and paste this address.");
    expect(c.movesOn).toBe('This page moves on by itself when Claude is connected.');
    expect([c.failedTitle, c.failedBody]).toEqual(["That didn't connect", "Nyx hasn't heard from Claude Code yet. Paste the lines again, and sign in when your browser opens."]);
  });

  it('an earlier brief is not ready on this server (the lead\'s words)', () => {
    expect(W.briefNotReady).toEqual({ title: "That brief isn't ready yet", body: "Nyx can't open earlier briefs on this server yet.", goToMine: 'Go to Mine' });
  });

  it('set-up is not ready on this server (the lead\'s words)', () => {
    const n = W.setup.notReady;
    expect([n.title, n.body, n.goToMine]).toEqual(["Set-up isn't ready yet", "Nyx can't run set-up on this server yet. Your pages and your team's pages work as usual.", 'Go to Mine']);
  });

  it('set-up: connected (the spec), questions and check (the notes, then the spec)', () => {
    const c = W.setup.connect;
    expect([c.done, c.connected, c.signedInAs('Tamsin Okafor'), c.canRead, c.on, c.off, c.next]).toEqual([
      'That part is done. Check what it can read, then carry on.', 'Claude is connected', 'Signed in as Tamsin Okafor', 'What your Claude can read', 'On', 'Off', 'Next',
    ]);
    expect(c.none).toBe('Nothing turned on yet.');
    expect(c.canReadNote).toBe('You turn these on in Claude. The more it can read, the more the brief covers. Nyx itself never sees your mail or messages.');
    const q = W.setup.questions;
    expect([q.title, q.sub, q.copy, q.request]).toEqual(['Say "Set up Nyx" to Claude', 'It asks six questions; this page fills in as you answer.', 'Copy Set up Nyx', 'Set up Nyx']);
    expect([q.answeredOf(3, 6), q.answered('9:05 AM'), q.answered(null), q.asking, q.notYet]).toEqual(['3 of 6 answered', 'Answered 9:05 AM', 'Answered', 'Claude is asking this now', 'Not yet']);
    expect(q.saveNote).toBe("Nothing is saved until you've checked your answers on the next page.");
    expect(Object.values(q.titles)).toEqual(['What to call your Claude, and how it should talk', 'What you really do, and who is on your team', 'What to take off your plate', 'What it must never do', 'Your hours, and when you want the brief', 'Three things you are working on']);
    expect(q.quietBody(3)).toBe('Your 3 answers are kept. Go back to that chat with Claude and say "carry on with Nyx".');
    const k = W.setup.check;
    expect([k.title, k.sub, k.save, k.saveRequest, k.fixRequest('Your work'), k.fix, k.add, k.unsaid]).toEqual([
      "Here's what I understood", "Read it through. Fix anything that's off, then save. Nothing is saved yet.", 'Yes, save this', 'Save my Nyx answers as they are.', 'Change my Nyx answer about Your work.', 'Fix', 'Add', "You haven't said yet.",
    ]);
    expect([k.missingTitle, k.missingBody]).toEqual(['One answer is missing', 'Say at least one thing your Claude must never do. Then you can save.']);
  });

  it('no word of ours has an em dash (the repo has none)', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync('src/lib/words.ts', 'utf8')).not.toContain('\u2014');
  });

  it('the unreachable line and the cut line', () => {
    expect(W.unreachable).toBe("Nyx can't be reached right now. Try again in a minute.");
    expect(W.textCut).toMatch(/too long/);
  });
});

// Never "he", "she", "him", "her", "his" or "hers" for a person, in any word the app can say (ruled).
const PRONOUN = /\b(he|she|him|her|his|hers)\b/i;
const strings = (v: unknown, out: string[] = []): string[] => {
  if (typeof v === 'string') out.push(v);
  else if (typeof v === 'function') {
    // call a word function with samples, including the empty and the odd ones
    for (const args of [['A B'], ['A B', 'C D'], ['A B', 'C D', 'E F'], ['mail', true, 'x', null], [true], [false], [{ kind: 'late', days: 2 }], [{ kind: 'due', days: 1 }], ['team', 'x', 'y'], ['mine', 'changed', 'x'], [3]]) {
      try {
        const r = (v as (...a: unknown[]) => unknown)(...args);
        if (r !== undefined) strings(r, out);
      } catch {
        /* wrong sample for this word */
      }
    }
  } else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
};

describe('no pronoun for a person', () => {
  it('is in none of the words', () => {
    const all = strings(W);
    expect(all.length).toBeGreaterThan(100);
    expect(all.filter((t) => PRONOUN.test(t))).toEqual([]);
  });
  it('is not in the words module source either', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync('src/lib/words.ts', 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');
    expect([...text.matchAll(/'[^']*'|"[^"]*"|`[^`]*`/g)].map((m) => m[0]).filter((t) => PRONOUN.test(t))).toEqual([]);
  });
  it('is not in the fixtures', async () => {
    const f = await import('../mock/fixtures.ts');
    const all = strings([f.START, f.PAGES, f.ME_STATES, f.SETUP, f.BRIEFS]);
    expect(all.filter((t) => PRONOUN.test(t))).toEqual([]);
  });
});

describe('the words of the My team and Company lists and of the new shared page (UI-SPEC section 5)', () => {
  it('say the header, the field, the filters and the button as the spec does', () => {
    expect(W.team.header('team', 'Atlas', 14)).toBe('Atlas, 14 pages. Everyone on the team can read them. Owners and curators decide on changes.');
    expect(W.team.header('company', 'Example Co', 1)).toBe('Example Co, 1 page. Everyone here can read them. Page owners decide on changes.');
    expect(W.team.headerEmpty('team', 'Atlas')).toBe('Atlas. Everyone on the team can read these pages.');
    expect(W.team.searchLabel('team')).toBe('Search in My team');
    expect(W.team.searchLabel('company')).toBe('Search in Company');
    expect(W.team.searchHint).toBe('Type a word or two');
    expect([W.team.filters.all(14), W.team.filters.due(3), W.team.filters.yours(4)]).toEqual(['All, 14', 'Review due, 3', 'Yours, 4']);
    expect(Object.values(W.team.columns)).toEqual(['Page', 'Owner', 'Checked', 'Review']);
    expect([W.team.add, W.team.suggest, W.team.seeAll(24), W.team.reviewBy('Jan 12')]).toEqual(['Add a page', 'Suggest a new page', 'See all 24', 'By Jan 12']);
  });
  it('say searching, none and empty as the spec does', () => {
    expect(W.team.found('team', 2, 'refund')).toBe('2 pages with "refund" in My team');
    expect(W.team.found('company', 1, 'x')).toBe('1 page with "x" in Company');
    expect(W.team.noneTitle('team', 'parking')).toBe('Nothing in My team about "parking"');
    expect(W.team.noneBody).toBe('Try another word, or look in every place.');
    expect([W.team.lookEverywhere, W.team.clearSearch]).toEqual(['Look in all places', 'Clear the search']);
    expect(W.team.empty.title('team')).toBe('No pages in My team yet');
    expect(W.team.empty.title('company')).toBe('No Company pages yet');
    expect(W.team.empty.body('team')).toBe('Team pages hold what your team needs to know. Each one has an owner, a source and a date, so people can trust it.');
    expect(W.team.empty.body('company')).toBe('Company pages hold the facts everyone should be able to rely on. Each one has an owner, a source and a date.');
    expect([W.team.empty.addFirst, W.team.empty.suggestFirst, W.team.empty.backToMine]).toEqual(['Add the first page', 'Suggest the first page', 'Back to Mine']);
  });
  it('say the new page as the spec does', () => {
    expect(W.newPage.title('team')).toBe('New page for My team');
    expect(W.newPage.sub('Atlas')).toBe('Everyone in Atlas will be able to read it.');
    expect(W.newPage.belongsTitle).toBe('Who it belongs to');
    expect(W.newPage.belongsCurator('Atlas')).toBe("You'll own this page. You're the curator for Atlas, so you can publish it yourself. The history will say you wrote it and approved it.");
    expect([W.newPage.publish('team'), W.newPage.askCurator, W.newPage.throwAway, W.newPage.suggest]).toEqual(['Publish to My team', 'Ask another curator first', 'Throw it away', 'Suggest a new page']);
    expect([W.newPage.missing.one, W.newPage.missing.two]).toEqual(['One thing is missing', 'Two things are missing']);
    expect(W.newPage.missing.body('team')).toBe('A team page needs a source and its date before it can be sent.');
  });
  it('the note after a send names who was asked when it is known', () => {
    expect(W.team.sent('team', 'Ana')).toBe('Sent to Ana. The page shows up in My team when it is approved.');
    expect(W.team.sent('company', null)).toBe('Sent.'); // (an answer that could not be read says only that it was sent)
  });
});

describe('the words of the gear panel', () => {
  it('are Appearance, Dark and Light', () => expect(W.theme).toEqual({ appearance: 'Appearance', dark: 'Dark', light: 'Light' }));
});
