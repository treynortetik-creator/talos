// The HTTP definitions read by the web app. http.ts includes these same rows, in the same positions,
// without making a phone construct the schemas for all the relay's other routes.
import { z } from 'zod'
import type { RouteDef } from './http.ts'
import { linkRouteDefs } from './http-link.ts'
import { ConnId, DeviceId, HttpsUrl, IntegrationId, IsoTs, ThreadId } from './ids.ts'
import { AttachmentRef, DeviceProof, InboxItem, JwkP256 } from './models.ts'
import { newMacRouteDefs } from './new-mac.ts'
import { SetupSpec } from './setup.ts'

const Opaque = z.record(z.string(), z.unknown())
const Empty = z.object({})

export const ConnectionStatus = z.enum(['active', 'paused', 'error'])
export const Connection = z.object({
  id: ConnId,
  integration: IntegrationId,
  name: z.string().max(80),
  thread: ThreadId,
  status: ConnectionStatus,
  /** The device that created the connection or last changed its signing secret. Missing: not known. */
  setup_device_id: DeviceId.nullish(),
  paused_by_device_removal: z.boolean().optional(),
  filters: z.record(z.string(), z.boolean()),
  created_at: IsoTs,
  last_event_at: IsoTs.nullable(),
  kept_24h: z.number().int(),
  received_24h: z.number().int(),
  /** Slack only: whose Slack it listens to, the owner's or an agent's bot (set when the connection is made). */
  identity: z.enum(['owner', 'bot']).optional(),
})
export const Delivery = z.object({
  at: IsoTs,
  status: z.number().int(),
  reason: z.string().max(200).optional(),
})
export const ConnectionCreate = z.object({
  integration: IntegrationId,
  name: z.string().min(1).max(80),
  thread: ThreadId.optional(),
  filters: z.record(z.string(), z.boolean()).optional(),
  fields: z.record(z.string(), z.string()).optional(),
})
export const ConnectionCreated = Connection.extend({
  /** Shown once. */
  hook_url: HttpsUrl,
  secret: z.string().optional(),
  /**
   * Pasted-script connections (Gmail on a work account; Gmail, Calendar and Forward, no longer offered) get a one-time claim code instead of a secret; the pasted script
   * trades it for the secret at `/claim`. Shown once.
   */
  claim_code: z.string().optional(),
})

export const authRouteDefs = {
  enrollOptions: {
    method: 'POST',
    path: '/api/auth/enroll/options',
    auth: 'code_auth',
    req: z.object({ code_auth: z.string() }),
    res: Opaque,
  },
  enrollVerify: {
    method: 'POST',
    path: '/api/auth/enroll/verify',
    auth: 'code_auth',
    req: z.object({ code_auth: z.string(), response: Opaque, device_name: z.string().max(80).optional() }),
    res: z.object({ ok: z.literal(true) }),
    note: 'sets the session cookie',
  },
  enrollSession: {
    method: 'POST',
    path: '/api/auth/enroll/session',
    auth: 'code_auth',
    req: z.object({ code_auth: z.string() }),
    res: z.object({ ok: z.literal(true) }),
    note: 'native shells: a live, unused code with no passkey yields an UNPINNED session (credential_id null) and sets the cookie; the code is not burned (device/verify burns it); one session per code',
  },
  loginOptions: {
    method: 'POST',
    path: '/api/auth/login/options',
    auth: 'none',
    req: Empty,
    res: Opaque,
  },
  loginVerify: {
    method: 'POST',
    path: '/api/auth/login/verify',
    auth: 'none',
    req: z.object({ response: Opaque }),
    res: z.object({ ok: z.literal(true) }),
    note: 'sets the session cookie',
  },
  deviceVerify: {
    method: 'POST',
    path: '/api/auth/device/verify',
    auth: 'session+code_auth',
    req: z.object({
      device: z.object({ id: DeviceId, name: z.string().min(1).max(80), pubkey_jwk: JwkP256 }),
      binding: z.string().min(1).max(200),
      code_auth: z.string(),
      /** The passkey's COSE public key (base64url); the binding HMAC covers it (docs/CLAUDE-CODE.md C3.6). */
      credential_public_key: z
        .string()
        .regex(/^[A-Za-z0-9_-]{16,2048}$/)
        .optional(),
      /**
       * WP-N0: proof of possession of the device's private key (packages/protocol/src/device-proof.ts). Required when the
       * device is already pinned: without it the relay answers 409 `device_proof_required` with a fresh `challenge` (the
       * nonce to sign); sign it and send the same request again with `proof`.
       */
      proof: DeviceProof.optional(),
    }),
    res: z.object({ accepted: z.literal(true) }),
    note: '202 (enrollment half 2); 409 device_proof_required {challenge} for an already-pinned device',
  },
  deviceProveOptions: {
    method: 'POST',
    path: '/api/auth/device/prove/options',
    auth: 'session',
    req: Empty,
    // `proven: true` (no challenge) when this session's device already proved its key.
    res: z.object({ challenge: z.string().optional(), proven: z.boolean().optional() }),
    note: 'a challenge for the session device to sign (SESSION_PROOF_CODE_ID in device-proof.ts); lets an open browser upgrade without signing out',
  },
  deviceProve: {
    method: 'POST',
    path: '/api/auth/device/prove',
    auth: 'session',
    req: z.object({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }),
    res: z.object({ ok: z.literal(true) }),
    note: '401 device_proof_invalid on a wrong or reused proof; the first proof also ends sessions attached to the device without one',
  },
} as const satisfies Record<string, RouteDef>

export const mediaRouteDefs = {
  mediaUpload: {
    method: 'POST',
    path: '/api/media',
    auth: 'session',
    res: AttachmentRef,
    note: 'raw body; headers Content-Type, X-Talos-Name, X-Talos-Sha256, X-Talos-Duration-Ms, X-Talos-CSRF: 1',
  },
  mediaGet: {
    method: 'GET',
    path: '/media/:id',
    auth: 'session',
    note: 'raw bytes, Accept-Ranges, sandbox CSP (5.4)',
  },
  mediaPage: {
    method: 'GET',
    path: '/media/:id/page',
    auth: 'session',
    note: 'sandboxed HTML attachment page (5.4); an app page whose stored policy will not parse gets LOCKED_PAGE_CSP (no script)',
  },
  mediaApp: {
    method: 'GET',
    path: '/media/:id/app',
    auth: 'session',
    note: 'MCP app page (M3.5): 404 unless text/html with an approved app_csp; sandbox allow-scripts + buildAppCsp; 410 + rehydrate',
  },
} as const satisfies Record<string, RouteDef>

export const connectionRouteDefs = {
  catalog: {
    method: 'GET',
    path: '/api/integrations/catalog',
    auth: 'session',
    res: z.array(SetupSpec),
  },
  connectionsList: {
    method: 'GET',
    path: '/api/connections',
    auth: 'session',
    res: z.array(Connection),
  },
  connectionCreate: {
    method: 'POST',
    path: '/api/connections',
    auth: 'session',
    req: ConnectionCreate,
    res: ConnectionCreated,
  },
  connectionGet: {
    method: 'GET',
    path: '/api/connections/:id',
    auth: 'session',
    res: Connection,
  },
  connectionPatch: {
    method: 'PATCH',
    path: '/api/connections/:id',
    auth: 'session',
    req: z.object({
      name: z.string().min(1).max(80).optional(),
      thread: ThreadId.optional(),
      status: z.enum(['active', 'paused']).optional(),
      filters: z.record(z.string(), z.boolean()).optional(),
    }),
    res: Connection,
  },
  connectionDelete: {
    method: 'DELETE',
    path: '/api/connections/:id',
    auth: 'session',
    note: '204',
  },
  connectionRotate: {
    method: 'POST',
    path: '/api/connections/:id/rotate',
    auth: 'session',
    req: Empty,
    res: z.object({ secret: z.string(), claim_code: z.string().optional() }),
  },
  connectionTest: {
    method: 'POST',
    path: '/api/connections/:id/test',
    auth: 'session',
    req: Empty,
    res: z.object({ ok: z.boolean(), detail: z.string().max(500).optional() }),
  },
  connectionCredentials: {
    method: 'POST',
    path: '/api/connections/:id/credentials',
    auth: 'session',
    req: z.object({ fields: z.record(z.string(), z.string()) }),
    res: z.object({ ok: z.boolean(), detail: z.string().max(500).optional() }),
  },
  connectionDeliveries: {
    method: 'GET',
    path: '/api/connections/:id/deliveries',
    auth: 'session',
    res: z.array(Delivery),
  },
  inboxList: {
    method: 'GET',
    path: '/api/inbox',
    auth: 'session',
    res: z.object({
      items: z.array(InboxItem),
      counts: z.object({ priority: z.number().int(), other: z.number().int() }),
      truncated: z.boolean().optional(),
      unreadable: z.number().int().optional(), // rows this list left out because they no longer open; absent when none
      full: z.boolean().optional(), // so many old new items that the oldest are deleted before their time
      expiring: z.object({ priority: z.number().int(), other: z.number().int() }).optional(), // new items deleted within 7 days
    }),
    note: 'query: tab=priority|other; state=done lists finished items of both tabs instead (the default lists exclude done)',
  },
} as const satisfies Record<string, RouteDef>

export const downloadRouteDefs = {
  macDownload: {
    method: 'GET',
    path: '/download/mac',
    auth: 'none',
    note: "302 to the newest release's disk image (the invite page's button); the release page when the feed cannot be read",
  },
} as const satisfies Record<string, RouteDef>

export const webRoutes = {
  ...authRouteDefs,
  ...mediaRouteDefs,
  ...connectionRouteDefs,
  ...linkRouteDefs,
  ...newMacRouteDefs,
  ...downloadRouteDefs,
}
