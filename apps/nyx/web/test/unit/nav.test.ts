import { expect, it } from 'vitest';
import { PLACES, TOOLS, currentFor } from '#lib/nav.ts';

it('has the places in the spec order', () => {
  expect([...PLACES, ...TOOLS].map((n) => n.href)).toEqual(['/', '/team', '/company', '/search', '/explore', '/reviews', '/settings']);
});

it('says "page" for the page you are on, and "true" for the place you are inside', () => {
  expect(currentFor('/', '/', null)).toBe('page');
  expect(currentFor('/', '/search', null)).toBeUndefined();
  expect(currentFor('/reviews', '/reviews', null)).toBe('page');
  expect(currentFor('/reviews', '/reviews/abc', null)).toBe('true');
  expect(currentFor('/search', '/searching', null)).toBeUndefined();
  expect(currentFor('/team', '/page/x', 'team')).toBe('true');
  expect(currentFor('/', '/page/x', 'mine')).toBe('true');
  expect(currentFor('/company', '/page/x', 'team')).toBeUndefined();
  expect(currentFor('/', '/page/x', null)).toBeUndefined();
});

it('says "true" for the graph while the person is inside Explore', () => {
  expect(currentFor('/explore', '/explore', null)).toBe('page');
  expect(currentFor('/explore', '/explore/graph', null)).toBe('true');
  expect(currentFor('/explore', '/exploring', null)).toBeUndefined();
});
