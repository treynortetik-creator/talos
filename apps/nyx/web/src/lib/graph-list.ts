// The list that carries the same pages and links as the graph (pure; the page draws it, with scripts and without). By place, then section; a page is a link to its own
// screen, with the pages it links to and the pages that link to it. Titles are plain text here: they are set as text, never as markup.
import { PLACE_ORDER, buildModel, placeCounts } from './graph-logic.ts';
import { pageHref } from './links.ts';
import type { GraphData, GraphPlaceKind } from './server/types-graph.ts';
import { W } from './words.ts';

export interface LinkView { title: string; href: string | null }
export interface ListedPage {
  key: string;
  title: string;
  /** Null for an id that is not a page's: the title is then plain text. */
  href: string | null;
  linksTo: LinkView[];
  linkedFrom: LinkView[];
  /** "[n] links" for the fold-out; null when the page has no links. */
  count: string | null;
}
export interface ListedSection { key: string; name: string; pages: ListedPage[] }
export interface ListedGroup { key: string; kind: GraphPlaceKind; heading: string; total: string; sections: ListedSection[] }
export interface GraphListView {
  meta: string;
  truncatedNote: string | null;
  edgesNote: string | null;
  legend: { kind: GraphPlaceKind; label: string; total: string }[];
  groups: ListedGroup[];
  empty: boolean;
}

const LABEL: Record<GraphPlaceKind, string> = { mine: W.nav.mine, team: W.nav.team, company: W.nav.company };
const byText = (a: string, b: string): number => a.toLowerCase().localeCompare(b.toLowerCase()) || (a < b ? -1 : a > b ? 1 : 0);

export function graphListView(d: GraphData): GraphListView {
  const m = buildModel(d);
  const title = (i: number): string => W.titleOf(d.nodes[i]!.title);
  const link = (i: number): LinkView => ({ title: title(i), href: pageHref(d.nodes[i]!.id) });
  // a place is a group: Mine, each of the teams (by name), the Company; a place with no pages has none
  const groups = new Map<string, { kind: GraphPlaceKind; name: string; items: number[] }>();
  for (const [i, n] of d.nodes.entries()) {
    const key = `${n.place.kind}:${n.place.kind === 'team' ? n.place.id : ''}`;
    const g = groups.get(key) ?? { kind: n.place.kind, name: n.place.name, items: [] };
    g.items.push(i);
    groups.set(key, g);
  }
  const ordered = [...groups.entries()].sort(([, a], [, b]) => PLACE_ORDER.indexOf(a.kind) - PLACE_ORDER.indexOf(b.kind) || byText(a.name, b.name));
  const out: ListedGroup[] = ordered.map(([key, g]) => {
    const names = [...new Set(g.items.map((i) => d.nodes[i]!.section))];
    names.sort((a, b) => (a === null ? 1 : b === null ? -1 : byText(a, b)));
    return {
      key, kind: g.kind, heading: W.placeLine(g.kind, g.name, g.name), total: W.explore.pages(g.items.length),
      sections: names.map((name, n) => ({
        key: `${key}-${name ?? '-'}-${n}`, name: name ?? W.team.otherPages,
        pages: g.items.filter((i) => d.nodes[i]!.section === name).sort((a, b) => byText(title(a), title(b)) || a - b).map((i): ListedPage => {
          const to = [...new Set(m.out[i]!)].sort((a, b) => byText(title(a), title(b)) || a - b);
          const from = [...new Set(m.inn[i]!)].sort((a, b) => byText(title(a), title(b)) || a - b);
          return { key: d.nodes[i]!.id, title: title(i), href: pageHref(d.nodes[i]!.id), linksTo: to.map(link), linkedFrom: from.map(link), count: m.degree[i]! > 0 ? W.explore.links(m.degree[i]!) : null };
        }),
      })),
    };
  });
  const counts = placeCounts(m);
  return {
    meta: W.explore.meta(d.nodes.length, d.total, d.edges.length),
    truncatedNote: d.truncated ? W.explore.truncated(d.nodes.length, d.total) : null,
    edgesNote: d.edgesTruncated ? W.explore.edgesCut : null,
    legend: PLACE_ORDER.map((kind, k) => ({ kind, label: LABEL[kind], total: W.explore.pages(counts[k]!) })).filter((_, k) => counts[k]! > 0),
    groups: out,
    empty: d.nodes.length === 0,
  };
}

const TEAM_PLACE = /^team:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The place the address asks the graph about: mine, company or a team by its id; anything else is every place (null). */
export const graphPlaceParam = (v: string | null): string | null => (v === 'mine' || v === 'company' || (v !== null && TEAM_PLACE.test(v)) ? v : null);
