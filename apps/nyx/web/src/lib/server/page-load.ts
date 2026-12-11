import { checked, coreFor } from './load.ts';
import { PATHS } from './paths.ts';
import { parsePage } from './validate.ts';
import type { Page } from './types.ts';

export type PageResult = { ok: true; page: Page } | { ok: false; error: unknown };

/**
 * A page is asked for once per request, by whichever load gets here first (the layout and the page load run side by side).
 * The layout looks only at 401, which ends the whole answer; the page load turns any other failure into its own status.
 */
export function getPage(locals: App.Locals, id: string): Promise<PageResult> {
  locals.pageLoad ??= (async (): Promise<PageResult> => {
    try {
      const raw = await coreFor(locals.session!).get(PATHS.page(id));
      return { ok: true, page: checked(() => parsePage(raw)) };
    } catch (error) {
      return { ok: false, error };
    }
  })();
  return locals.pageLoad;
}
