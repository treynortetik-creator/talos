import { dayOf, formatDay, formatTime } from './dates.ts';
import { linkMap, pageHref } from './links.ts';
import { httpsOnly, parseRich, type Block } from './richtext.ts';
import { reviewLabelFromLeft } from './review.ts';
import type { Page } from './server/types.ts';
import { W } from './words.ts';

export interface DisagreementSide {
  head: string;
  statement: string;
  sources: string;
  owner: string | null;
}
export interface PageView {
  blocks: Block[];
  title: string;
  placeLine: string;
  /** "[Owner] owns this page. The owner or a curator decides." on a shared page; null on Mine and when the page names no owner. */
  whoDecides: string | null;
  /** What this person is offered. Edit is a real link; the other two are plain text until their screens exist. */
  actions: { edit: boolean; suggestForTeam: boolean; suggestChange: boolean };
  facts: { owner: string | null; source: { name: string; link: string | null; date: string | null } | null; checked: string; review: { date: string; chip: { text: string; tone: 'plain' | 'amber' } } | null };
  /** The newest version: the one row of History the contract can fill. */
  history: { what: string; when: string } | null;
  linkedFrom: { id: string; href: string | null; title: string; line: string }[];
  linkedMore: boolean;
  disagreements: { key: string; title: string; body: string; mine: DisagreementSide; other: DisagreementSide; openHref: string | null; openLabel: string }[];
  saved: string | null;
  truncated: boolean;
}

/** "Dec 8, 2026, 6:41 AM": the page can be old, so the year is always said (a page has no clock of its own to compare with). */
const dayAndTime = (at: string, zone: string): string => `${formatDay(dayOf(at, zone))}, ${formatTime(at, zone)}`;

export function pageView(p: Page, zone: string, justSaved: boolean, hasTeam: boolean): PageView {
  const mine = p.place === 'mine';
  const me = p.owner?.me ?? false;
  const who = (x: { name: string; me?: boolean } | null): string | null => (x ? (x.me ? W.you : x.name) : null);
  return {
    truncated: p.truncated,
    title: W.titleOf(p.title),
    blocks: parseRich(p.body, { ops: 0, links: linkMap(p.links) }),
    placeLine: W.placeLine(p.place, p.placeName, p.placeName),
    whoDecides: !mine && p.owner ? W.whoDecides(p.owner.name, me) : null,
    actions: { edit: p.can.edit, suggestForTeam: mine && p.can.edit && hasTeam, suggestChange: !mine && p.can.propose },
    facts: {
      owner: who(p.owner),
      source: p.source ? { name: p.source.name, link: httpsOnly(p.source.link), date: p.source.date ? formatDay(p.source.date) : null } : null,
      checked: formatDay(p.checked),
      review: p.review ? { date: formatDay(p.review.by), chip: W.pageReview(reviewLabelFromLeft(p.review.daysLeft)) } : null,
    },
    history: p.lastChange
      ? { what: W.lastChange(p.lastChange.version, p.lastChange.by ? (p.lastChange.by.me ? 'you' : p.lastChange.by.name) : null, p.lastChange.selfApproved), when: dayAndTime(p.lastChange.at, zone) }
      : null,
    linkedFrom: p.linkedFrom.map((l) => ({ id: l.id, href: pageHref(l.id), title: W.titleOf(l.title), line: W.placeName(l.place) })),
    linkedMore: p.linkedFromMore,
    disagreements: p.disagreements.map((d, i) => {
      const otherName = d.owner?.name ?? null;
      const here = who(p.owner);
      const names = [p.owner && !me ? p.owner.name : null, otherName].filter((n): n is string => n !== null);
      return {
        key: `${d.id}-${i}`,
        title: W.disagreeTitle,
        body: W.disagreeBodyOf([...new Set(names)]),
        mine: { head: W.thisPage(p.place), statement: p.oneLine, sources: p.source?.date ? W.disagreeSources(formatDay(p.source.date), formatDay(p.checked)) : W.disagreeChecked(formatDay(p.checked)), owner: here ? W.disagreeOwner(here) : null },
        other: { head: W.otherPage(W.titleOf(d.title), d.place), statement: d.oneLine, sources: d.sourceDate ? W.disagreeSources(formatDay(d.sourceDate), formatDay(d.checked)) : W.disagreeChecked(formatDay(d.checked)), owner: otherName ? W.disagreeOwner(otherName) : null },
        openHref: pageHref(d.id),
        openLabel: W.openOther(W.titleOf(d.title)),
      };
    }),
    saved: justSaved && p.lastChange ? W.savedAt(formatTime(p.lastChange.at, zone)) : null,
  };
}
