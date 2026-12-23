import { describe, expect, it } from 'vitest';
import { backFrom, canSave, moveFrom, readbackRows, stepFor } from '#lib/setup.ts';
import type { SetupStatus } from '#lib/server/types.ts';
import { parseSetupStatus } from '#lib/server/validate.ts';
import { SETUP } from '../mock/fixtures.ts';

const status = (name: string, over: Partial<SetupStatus> = {}): SetupStatus => ({ ...parseSetupStatus(JSON.parse(JSON.stringify(SETUP[name]))), ...over });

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
});

describe('the step /setup goes to', () => {
  it('is Connect until Claude is connected, Questions while answering, Check at six answers, and Mine once it is done', () => {
    expect(stepFor(status('notconnected'))).toBe('/setup/connect');
    for (const n of ['connected', 'nosources', 'asking3', 'asking1', 'paused3']) expect(stepFor(status(n)), n).toBe('/setup/questions');
    for (const n of ['ready', 'missing']) expect(stepFor(status(n)), n).toBe('/setup/check');
    expect(stepFor(status('done'))).toBe('/');
  });
});

describe('a screen that is later than the core\'s step sends the person back to the core\'s step', () => {
  it('Check with three answers goes to Questions; Questions before Claude is connected goes to Connect; Saved before it is saved goes to the core\'s step', () => {
    expect(backFrom('check', status('asking3'))).toBe('/setup/questions');
    expect(backFrom('check', status('connected'))).toBe('/setup/questions');
    expect(backFrom('check', status('notconnected'))).toBe('/setup/connect');
    expect(backFrom('questions', status('notconnected'))).toBe('/setup/connect');
    expect(backFrom('done', status('ready'))).toBe('/setup/check');
    expect(backFrom('done', status('asking3'))).toBe('/setup/questions');
    expect(backFrom('done', status('notconnected'))).toBe('/setup/connect');
  });
});

