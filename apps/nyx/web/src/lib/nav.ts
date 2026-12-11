import { W } from './words.ts';

export type PlaceKind = 'mine' | 'team' | 'company';
/** The order never changes: places first, then search, explore, reviews, settings (settings is the top-right icon on a phone; explore is the icon beside it). */
export const PLACES = [
  { href: '/', label: W.nav.mine, mark: 'mine' },
  { href: '/team', label: W.nav.team, mark: 'team' },
  { href: '/company', label: W.nav.company, mark: 'company' },
] as const;
export const TOOLS = [
  { href: '/search', label: W.nav.search, icon: 'search' },
  { href: '/explore', label: W.nav.explore, icon: 'explore' },
  { href: '/reviews', label: W.nav.reviews, icon: 'reviews' },
  { href: '/settings', label: W.nav.settings, icon: 'settings' },
] as const;

/** Where the person is, for one link: "page" when this link is the page they are on, "true" when they are inside it (a page of this place, a review of Reviews). */
export function currentFor(href: string, path: string, pagePlace?: PlaceKind | null): 'page' | 'true' | undefined {
  if (path === href) return 'page';
  if (path.startsWith('/page/') && pagePlace) return PLACES.find((p) => p.mark === pagePlace)?.href === href ? 'true' : undefined;
  return href !== '/' && path.startsWith(`${href}/`) ? 'true' : undefined;
}
