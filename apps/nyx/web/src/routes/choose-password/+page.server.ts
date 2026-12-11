import type { PageServerLoad } from './$types';

const KNOWN = ['link_dead', 'too_short', 'too_long', 'too_common', 'too_many'] as const;

// Never asks the core. The link's secret is after a "#", so this server never sees it: the page reads it itself (see +page.svelte).
// `e` is one of five known codes, else ignored.
export const load: PageServerLoad = ({ url }) => {
  const e = url.searchParams.get('e');
  return { error: KNOWN.find((k) => k === e) ?? null };
};
