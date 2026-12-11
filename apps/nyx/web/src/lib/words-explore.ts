// The words of the Explore screens: the page tree, and the pages-and-links view. Used through W.explore in words.ts. Every word here is new and on no board:
// they are the plainest short words, to be checked with the owner (all "NOT DRAWN"). "Page" and "link" are the words the rest of the app uses; this file has no other
// name for them.
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export const EXPLORE_WORDS = {
  /** NOT DRAWN: the screen's name (the list's entry, the top bar's icon, the heading and the tab title) */
  name: 'Explore',
  /** NOT DRAWN: the one line under the heading */
  intro: 'Every page you can read, by place and section.',
  /** NOT DRAWN: the filter box and its two buttons */
  filterLabel: 'Filter these pages',
  filterButton: 'Filter',
  clearFilter: 'Clear filter',
  /** NOT DRAWN: said for a place with no pages, and for a filter that matches none of its pages */
  emptyPlace: 'No pages here yet.',
  noMatch: (words: string): string => `No page matches "${words}".`,
  /** NOT DRAWN: the number of pages of a place or a section */
  pages: (n: number): string => plural(n, 'page', 'pages'),
  /** NOT DRAWN: the number of links of a page */
  links: (n: number): string => plural(n, 'link', 'links'),

  // Pages and links: every page the person can read and what it links to, as a list, and as a graph where the browser can draw one
  /** NOT DRAWN: the screen's heading and tab title */
  graphName: 'Pages and links',
  /** NOT DRAWN: the link from the tree to it, and the ways back to the list */
  seeGraph: 'See these pages as a graph',
  backToList: 'Back to the list',
  seeList: 'See the list',
  /** NOT DRAWN: the button after something went wrong */
  retry: 'Try again',
  /** NOT DRAWN: no pages at all */
  graphEmpty: 'No pages to show yet.',
  /** NOT DRAWN: the answer could not be read or the core failed */
  graphFailed: "Couldn't draw the graph. Try again.",
  /** The core's own words for a slow answer. */
  graphSlow: 'Try again in a moment.',
  /** NOT DRAWN: still busy with the last request, after one more try */
  graphBusy: 'Still busy with your last request. Try again in a moment.',
  /** NOT DRAWN: more pages than can be drawn: the list is the way */
  tooMany: 'There are too many pages to draw here. The list has all of them.',
  /** NOT DRAWN: "[shown] of [total] pages, [n] links", or "[total] pages, [n] links" when all are shown */
  meta: (shown: number, total: number, links: number): string => `${shown === total ? plural(total, 'page', 'pages') : `${shown} of ${total} ${total === 1 ? 'page' : 'pages'}`}, ${plural(links, 'link', 'links')}`,
  /** NOT DRAWN: fewer pages are here than there are; the most linked are kept */
  truncated: (shown: number, total: number): string => `Showing ${shown} of ${total} pages: the ones with the most links.`,
  /** NOT DRAWN: not every link between the pages is here */
  edgesCut: 'Not every link is shown.',
  /** NOT DRAWN: the heading of the three places, which are Mine, My team and Company */
  placesHeading: 'Places',
  /** NOT DRAWN: the heading of the list, and what each page's fold-out says */
  listHeading: 'Pages as a list',
  linksTo: 'Links to',
  linkedFrom: 'Linked from',
  /** NOT DRAWN: inside the no-scripts note */
  noScript: 'The graph needs scripts. The list below has the same pages and links.',

  // The graph drawn: what it says while it draws, and when it cannot be drawn here
  /** NOT DRAWN: while the graph is being made ready, and when that takes a while */
  drawing: 'Drawing your pages',
  stillDrawing: 'Still drawing your pages',
  /** NOT DRAWN: what the drawing is, for a screen reader (the list has the same pages) */
  canvasLabel: 'Your pages as a 3D graph. Drag to turn it, scroll or pinch to zoom, choose a page to see what it links to. The same pages are in the list.',
  /** NOT DRAWN: this browser cannot draw it (or lost the drawing): the list is all there is, and nothing is downloaded for it */
  noWebgl: "This browser can't draw the graph. The list has the same pages and links.",
  /** NOT DRAWN: the box that narrows the graph to some pages, and what it says when none match */
  findLabel: 'Find a page',
  noFind: 'No page matches.',
  /** NOT DRAWN: the panel of the chosen page */
  panelHeading: 'Chosen page',
  openPage: 'Open page',
  close: 'Close',
  back: 'Back',
  noLinks: 'No links.',
  moreNotDrawn: (n: number): string => `${n} more not drawn.`,
  /** NOT DRAWN: the one line of keys */
  keyHelp: 'Arrow keys move between linked pages. Enter opens the page. Plus and minus zoom. Escape closes.',
  /** NOT DRAWN: what is said aloud (a live region) as the person moves about the graph */
  say: {
    loaded: (pages: number, links: number, mine: number, team: number, company: number): string =>
      `${plural(pages, 'page', 'pages')} and ${plural(links, 'link', 'links')}. ${mine} in Mine, ${team} in My team, ${company} in Company.`,
    chosen: (title: string, place: string, to: number, from: number): string => `${title}, a page in ${place}. Links to ${plural(to, 'page', 'pages')}. Linked from ${plural(from, 'page', 'pages')}.`,
    none: 'No page chosen.',
    hidden: (place: string, shown: number): string => `${place} hidden. ${plural(shown, 'page', 'pages')} shown.`,
    shown: (place: string, shown: number): string => `${place} shown. ${plural(shown, 'page', 'pages')} shown.`,
    matches: (n: number): string => (n === 0 ? 'No page matches.' : `${plural(n, 'page', 'pages')} match.`),
  },
} as const;
