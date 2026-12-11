import type { PageResult } from '#lib/server/page-load.ts';
import type { Session } from '#lib/server/types.ts';

declare global {
  /** The address this build was made for (vite.config.ts `define`); empty when nothing was built (dev server, unit tests). */
  const __NYX_BUILT_ORIGIN__: string;
  /** The address of the graph's own bundle (vite.config.ts `define`, from the graph build); empty when nothing was built (the dev server loads the source). */
  const __NYX_GRAPH_URL__: string;
  /** True only in the graph bundle built for the end-to-end tests (vite.graph.config.ts): the test hooks are compiled out of every other build. */
  const __NYX_TEST_HOOKS__: boolean;
  namespace App {
    interface Locals {
      /** Null means signed out. The session cookie's value stays on the server; it is never sent to the browser. */
      session: Session | null;
      /** The page asked for in this request, asked for once. */
      pageLoad?: Promise<PageResult>;
    }
  }
}
export {};
