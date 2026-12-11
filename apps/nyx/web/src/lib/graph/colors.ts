// The graph's colours are the theme's: read from the tokens (tokens.css) when the graph is drawn and again when the theme changes, so dark and light both work and
// switching themes recolours it. Nothing is written here as a colour; a token that is missing is the page's own text colour, so the graph still draws.
export const GRAPH_TOKENS = {
  mine: '--me-fg',
  team: '--accent',
  company: '--org-fg',
  ground: '--bg',
  ink: '--text',
  ring: '--text',
  link: '--edge',
  lit: '--accent',
} as const;

export type GraphColors = Record<keyof typeof GRAPH_TOKENS, string>;

/** `get` gives a token's value (the page's computed style); `fallback` is the page's own text colour. */
export function readColors(get: (token: string) => string, fallback: string): GraphColors {
  const out = {} as GraphColors;
  for (const [part, token] of Object.entries(GRAPH_TOKENS) as [keyof GraphColors, string][]) out[part] = get(token).trim() || fallback;
  return out;
}

/** The colours as the page has them now (the browser only). */
export function pageColors(root: HTMLElement = document.documentElement): GraphColors {
  const style = getComputedStyle(root);
  return readColors((t) => style.getPropertyValue(t), style.color);
}
