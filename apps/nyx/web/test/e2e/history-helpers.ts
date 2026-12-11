import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { dayOf, formatDay, formatDayShort, formatTime } from '../../src/lib/dates.ts';
import { H, agoAt } from '../mock/history.ts';
import { noSideways, webSwitch } from './helpers.ts';

export { H };
/** The History screens are on in their own web app (the front sends the tests of this file to it); the other tests run against the plain one, where it is off. */
export const historyOn = (): Promise<void> => webSwitch('history');
export const historyOff = (): Promise<void> => webSwitch('on');

export const ZONE = 'Asia/Tokyo';
const today = (): string => dayOf(new Date().toISOString(), ZONE);
/** What a screen says of the day (with the no-break space it is written with: `plain` turns that into a space, for text that is compared as it is) */
/** What a screen says of the day `days` ago ("Nov 12"): worked out from the same clock, in the person's zone. */
export const dayLabel = (days: number): string => formatDayShort(dayOf(agoAt(days, '12:00'), ZONE), today());
/** The same day with its year, as a reason says it. */
export const dayYear = (days: number): string => formatDay(dayOf(agoAt(days, '12:00'), ZONE));
/** The clock time of a seeded version, as the screens say it. */
export const clockLabel = (days: number, clock: string): string => formatTime(agoAt(days, clock), ZONE);

export const HISTORY = (id: string): string => `/page/${id}/history`;
export const axe = async (page: Page): Promise<string[]> => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
export { noSideways };

/** What a person would see go wrong with a 4xx/5xx answer to a form post is logged by the browser itself: not an error of the page. */
export const watch = (page: Page, errors: string[]): void => {
  page.on('console', (m) => m.type() === 'error' && !/status of (4\d\d|5\d\d)|Failed to load resource/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
};
