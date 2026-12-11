import { expect, it } from 'vitest';
import { isPageId, linkMap, pageHref } from '#lib/links.ts';

it('only a real page id becomes an address; anything else stays text', () => {
  expect(pageHref('00000000-0000-4000-8000-000000000001')).toBe('/page/00000000-0000-4000-8000-000000000001');
  for (const bad of ['', 'x', '../../settings', '00000000-0000-4000-8000-00000000000g', '00000000-0000-4000-8000-000000000001/edit', '1 2', 'a?b=c', '%2e%2e', '00000000-0000-4000-8000-000000000001\n'])
    expect(pageHref(bad), JSON.stringify(bad)).toBeNull();
  expect(isPageId('00000000-0000-4000-8000-000000000001')).toBe(true);
});

it('the links of a page become a map from raw text to an address; a bad id and a repeat are left out', () => {
  const A = '00000000-0000-4000-8000-000000000001';
  const B = '00000000-0000-4000-8000-000000000002';
  const m = linkMap([{ raw: 'One', id: A }, { raw: 'Two|words', id: B }, { raw: 'Bad', id: '../../settings' }, { raw: 'One', id: B }]);
  expect([...m]).toEqual([['One', `/page/${A}`], ['Two|words', `/page/${B}`]]);
});
