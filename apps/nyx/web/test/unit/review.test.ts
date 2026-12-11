import { describe, expect, it } from 'vitest';
import { reviewLabel, reviewLabelFromLeft } from '#lib/review.ts';

const T = '2026-12-08';
describe('review labels', () => {
  it('says only the date until 7 days before', () => {
    expect(reviewLabel('2026-12-16', T)).toEqual({ kind: 'by' });
    expect(reviewLabel('2027-03-01', T)).toEqual({ kind: 'by' });
  });
  it('turns amber from 7 days before, down to the day itself', () => {
    expect(reviewLabel('2026-12-15', T)).toEqual({ kind: 'due', days: 7 });
    expect(reviewLabel('2026-12-09', T)).toEqual({ kind: 'due', days: 1 });
    expect(reviewLabel(T, T)).toEqual({ kind: 'due', days: 0 });
  });
  it('counts days late after the date', () => {
    expect(reviewLabel('2026-12-07', T)).toEqual({ kind: 'late', days: 1 });
    expect(reviewLabel('2026-12-01', T)).toEqual({ kind: 'late', days: 7 });
    expect(reviewLabel('2025-12-08', T)).toEqual({ kind: 'late', days: 365 });
  });
});

describe('review labels from the core\'s own days_left', () => {
  it('is the same label as from the dates', () => {
    expect(reviewLabelFromLeft(177)).toEqual({ kind: 'by' });
    expect(reviewLabelFromLeft(8)).toEqual({ kind: 'by' });
    expect(reviewLabelFromLeft(7)).toEqual({ kind: 'due', days: 7 });
    expect(reviewLabelFromLeft(0)).toEqual({ kind: 'due', days: 0 });
    expect(reviewLabelFromLeft(-1)).toEqual({ kind: 'late', days: 1 });
    expect(reviewLabelFromLeft(-7)).toEqual({ kind: 'late', days: 7 });
  });
});
