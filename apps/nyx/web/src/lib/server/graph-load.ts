import { graphPlaceParam } from '../graph-list.ts';
import { CoreError } from './core.ts';
import { checked, coreFor, failWith, requireSession } from './load.ts';
import { PATHS } from './paths.ts';
import { parseGraph } from './validate-graph.ts';

/** The core answers one graph call at a time per person: a second at once is 429 "busy". Wait as long as it says (two seconds when it says nothing, five at most) and ask once more. */
const BUSY_DEFAULT_S = 2;
const BUSY_MAX_S = 5;
const realSleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
/** The code in a 422 or 503 of the core's own, or ''. */
const codeOf = (e: CoreError): string => {
  const c = (e.body as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof c === 'string' ? c : '';
};

/**
 * The graph is asked for here, on the server, never from the browser: the session cookie does not leave it. Every answer of the real route ends in a screen of ours:
 * the pages and links; busy (after one more try); slow (the core's 503 graph_slow: a button to ask again, never asked again by itself); too big to draw (the list is the
 * way); or could not be read. A team that is not the person's is a 404, and signed out is sign-in, as everywhere.
 */
export async function loadGraph(event: Parameters<typeof requireSession>[0], sleep: (ms: number) => Promise<void> = realSleep) {
  const session = requireSession(event);
  const place = graphPlaceParam(event.url.searchParams.get('place'));
  const core = coreFor(session);
  const ask = async () => {
    const raw = await core.get(PATHS.graph(place));
    return checked(() => parseGraph(raw));
  };
  try {
    let data;
    try {
      data = await ask();
    } catch (e) {
      if (!(e instanceof CoreError) || e.kind !== 'busy') throw e;
      await sleep(Math.min(e.retryAfter ?? BUSY_DEFAULT_S, BUSY_MAX_S) * 1000);
      data = await ask();
    }
    return { screen: 'graph' as const, data, place };
  } catch (e) {
    if (e instanceof CoreError) {
      if (e.kind === 'busy') return { screen: 'busy' as const };
      if (e.kind === 'unreachable' && codeOf(e) === 'graph_slow') return { screen: 'slow' as const };
      if (e.kind === 'invalid') return { screen: codeOf(e) === 'too_large' ? ('toolarge' as const) : ('failed' as const) };
      if (e.kind === 'bad_request' || e.kind === 'failed') return { screen: 'failed' as const };
    }
    failWith(e, event);
  }
}
