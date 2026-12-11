// What the core's graph answer (GET /api/graph) is read into: pages, and the links between them as pairs of positions in `nodes` (the core names the two ends by page id).
export type GraphPlaceKind = 'mine' | 'team' | 'company';
export interface GraphNode {
  id: string;
  /** Plain text: control and direction characters are out, and it is at most 200 characters. It is never put in a page as markup. */
  title: string;
  place: { kind: GraphPlaceKind; id: string; name: string };
  section: string | null;
  review: 'ok' | 'due_soon' | 'late' | null;
}
export interface GraphData {
  /** The core's order: the most linked page first, then by title. */
  nodes: GraphNode[];
  /** [from, to]: the page the link is written on, and the page it opens. Each pair once; never a page to itself. */
  edges: [number, number][];
  /** All the pages the person may read, drawn or not. */
  total: number;
  /** Fewer pages are here than `total` (the most linked ones are kept). */
  truncated: boolean;
  /** Not every link between these pages is here. */
  edgesTruncated: boolean;
}
