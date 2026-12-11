// What the core expects of the edge in front of it (edge/routes.caddy). The core reports these on its /healthz; the edge reports its own on its
// /healthz under "edge"; scripts/deploy-check.ts compares the two against a live deployment, and test/edge-limits.test.ts against the files here.
import { createHash } from 'node:crypto';
import { UPLOAD_MAX_BYTES } from './import/stage.ts';

/** The edge files the routes hash covers, in this order: the production config and its path table (what the edge image runs). Caddyfile.dev is
 *  not covered: it is not in the image and the dev edge has no /healthz of its own. */
export const EDGE_HASHED_FILES = ['Caddyfile', 'routes.caddy'] as const;
/** The one way the routes hash is made: one sha256 over the bytes of EDGE_HASHED_FILES as they are, one after the other, lowercase hex.
 *  edge/Dockerfile does the same with `cat Caddyfile routes.caddy | sha256sum`. Any byte counts, comments included. */
export const routesHash = (files: readonly (Uint8Array | string)[]): string => {
  const h = createHash('sha256');
  for (const f of files) h.update(f);
  return h.digest('hex');
};
/** routesHash of edge/Caddyfile and edge/routes.caddy. The edge works its own out when its image is built and reports it on /healthz; this is the one
 *  the core expects. test/edge-limits.test.ts fails when either file changes and this does not, and prints the new value to set here. */
export const EDGE_ROUTES_HASH = '2603580ecf2c93e79497381ad7b2110016d04bf3b30e6f6c8d1d6c1ddd6ee696';
/** The edge's body cap for the one-time import upload and the web app's folder or zip upload: the core's own upload limit. */
export const EDGE_UPLOAD_MAX = UPLOAD_MAX_BYTES;
/** The edge's body cap for every other request. */
export const EDGE_GENERAL_MAX = 1024 * 1024;
