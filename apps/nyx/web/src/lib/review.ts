import { daysBetween, type Day } from './dates.ts';

/** Days before the review date when "Due in [n] days" starts (my choice, spec section 8). */
export const DUE_DAYS = 7;

export type ReviewLabel = { kind: 'by' } | { kind: 'due'; days: number } | { kind: 'late'; days: number };

/** The label a review date wears on the day `today`, both plain days in the person's zone. */
export function reviewLabel(reviewBy: Day, today: Day): ReviewLabel {
  return reviewLabelFromLeft(daysBetween(today, reviewBy));
}

/** The same label from the core's own `days_left` (below 0 is late), so a page needs no clock of ours. */
export function reviewLabelFromLeft(left: number): ReviewLabel {
  if (left < 0) return { kind: 'late', days: -left };
  return left <= DUE_DAYS ? { kind: 'due', days: left } : { kind: 'by' };
}
