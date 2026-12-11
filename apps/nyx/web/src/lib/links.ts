const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isPageId = (id: string): boolean => UUID.test(id);
/** A page's address, only for a real page id. Anything else is shown as text, never put into an address. */
export const pageHref = (id: string): string | null => (UUID.test(id) ? `/page/${id}` : null);

/** What the server said a page's links open, as the text parser reads them: the raw text between [[ and ]] to an address. Only a real page id makes an address; the first of a repeat wins. */
export function linkMap(links: readonly { raw: string; id: string }[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of links) {
    const href = pageHref(l.id);
    if (href && !m.has(l.raw)) m.set(l.raw, href);
  }
  return m;
}
