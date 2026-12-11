// The two optional fields of a proposal that the core checks (docs/API.md 11.9): the source's link and the day to review the page by. The same checks the core
// makes, so a bad one is said before anything is sent.
import { isDay } from './dates.ts';

/** The core's own pattern (src/pages-api.ts): https, a host with no user name, no spaces or control characters, no backslash, no bidi marks. */
const LINK = /^https:\/\/[^\s\u0000-\u001f\u007f\\@/?#‪-‮⁦-⁩]+(?:[/?#][^\s\u0000-\u001f\u007f\\‪-‮⁦-⁩]*)?$/;
export const LINK_MAX = 2_000;

/** A blank link is fine (the page's own stays). Anything else must be a lowercase https address with a host. */
export function linkCode(s: string): 'bad_format' | 'too_long' | null {
  const v = s.trim();
  if (!v) return null;
  if (v.length > LINK_MAX) return 'too_long';
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && u.hostname !== '' && LINK.test(v) ? null : 'bad_format';
  } catch {
    return 'bad_format';
  }
}

/** A blank day is fine (the core says: the day it is approved plus 180). Else a real day from 2000-01-01 to 2999-12-31. */
export function reviewByCode(s: string): 'bad_format' | null {
  const v = s.trim();
  if (!v) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && isDay(v) && v >= '2000-01-01' && v <= '2999-12-31' ? null : 'bad_format';
}
