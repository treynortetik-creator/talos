// The features live Nyx depends on, self-tested by the running build. The core reports them on /healthz and answers /healthz/live
// with 200 only when every one holds; /healthz/live is the core's Railway healthcheck path (DEPLOY.md section 1), so a core built
// without them fails its healthcheck (an older commit has no such path: 404) and Railway keeps the running deployment.
import { CLAUDE_CALLBACK, CLAUDE_COM_CALLBACK, redirectAllowed } from './oauth.ts';

/** claude-com-callback: Claude's claude.com OAuth callback is allowed next to claude.ai's.
 *  relay-callback-list: NYX_RELAY_CALLBACK may list several relays, separated by commas, and each one is an allowed redirect. */
export const LIVE_FEATURES = ['claude-com-callback', 'relay-callback-list'] as const;
export type LiveFeature = (typeof LIVE_FEATURES)[number];

/** raw: NYX_RELAY_CALLBACK as set; relayCallbacks: the list the server parsed out of it. */
export function liveFeatures(raw: string | undefined, relayCallbacks: readonly string[]): { ok: boolean; features: LiveFeature[]; missing: LiveFeature[] } {
  const holds: Record<LiveFeature, boolean> = {
    'claude-com-callback': redirectAllowed(CLAUDE_COM_CALLBACK, relayCallbacks) && redirectAllowed(CLAUDE_CALLBACK, relayCallbacks),
    'relay-callback-list': (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean).every((cb) => redirectAllowed(cb, relayCallbacks)),
  };
  const features = LIVE_FEATURES.filter((f) => holds[f]);
  const missing = LIVE_FEATURES.filter((f) => !holds[f]);
  return { ok: missing.length === 0, features, missing };
}
