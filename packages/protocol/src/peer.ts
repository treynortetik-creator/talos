// Linked agents (P1): the shapes two Talos installs of the same owner share. The relay takes a `peer` connection on its signed
// webhook inbox (/hook/peer/:connId, Standard Webhooks); the Mac's bridge POSTs a PeerMessage to the other relay. This file
// is types and constants only; nothing sends or receives yet.
import { z } from 'zod'
import { wellFormed } from './fts-query.ts'
import { ConnId, FleetJobId, HttpsUrl, IsoTs, newUlid, PeerMessageId } from './ids.ts'

/** The hello feature of a Mac that takes `peer.message`: the relay holds linked-agent frames for one that does not list it. */
export const PEER_FEATURE = 'peer/1'

export const PEER_LABELS = ['TASK', 'RESULT', 'BLOCK'] as const
export const PeerLabel = z.enum(PEER_LABELS)
export type PeerLabelT = z.infer<typeof PeerLabel>

/** UTF-8 bytes, not characters. */
export const PEER_TEXT_MAX_BYTES = 8192
/** A reply carries the incoming chain + 1; a message with chain above this is refused. */
export const PEER_CHAIN_MAX = 6
export const PEER_DAILY_CAP_DEFAULT = 50
export const PEER_DAILY_CAP_MAX = 500
/** Peers per install. */
export const PEER_MAX = 8
/** How long a sender keeps retrying one message. */
export const PEER_RETRY_HOURS = 24

/**
 * Names that read as a trust level, an author or an agent role (models.ts `author`, ChannelTrust, handoff_from, and the roles the
 * agent's own words use). A peer called `owner` would make "owner: <text>" look like the owner's word in a notice or a card.
 */
export const PEER_RESERVED_NAMES: readonly string[] = [
  'owner',
  'owner-voice',
  'system',
  'main',
  'agent',
  'talos',
  'lead',
  'worker',
  'admin',
  'root',
  'hook',
  'app',
  'me',
  'you',
  'user',
  'assistant',
  'external',
  'handoff',
  'wake',
  'share',
  'peer',
  'relay',
  'bridge',
]

/** A configured name for a peer (`work`), never a person or a company in code, and never a reserved word. */
export const PeerName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/)
  .refine((n) => !PEER_RESERVED_NAMES.some((w) => n === w || n.startsWith(`${w}-`) || n.endsWith(`-${w}`)), {
    message: 'reserved name', // the word itself, or it plus a hyphen at the start (owner-2) or end (the-owner)
  })
export const newPeerMessageId = (): string => `msg_${newUlid()}`
export const newFleetJobId = (): string => `fj_${newUlid()}`
/** The `kind` of a message between machines of one owner's fleet (taken only on a link marked fleet; see PeerConfig.fleet). */
export const PEER_KIND_FLEET = 'fleet'
/**
 * The `kind` of the one read-only job-status frame between fleet machines. One frame covers every open job to one machine: a request
 * carries `jobs` (job ids, at most FLEET_STATUS_JOBS_MAX) and nothing else; the report that answers it carries `job_states`, one
 * entry per job asked. It changes nothing on the far side except one queued report.
 */
export const PEER_KIND_FLEET_STATUS = 'fleet_status'
/**
 * What the far machine says about a job it was sent: `held` (the TASK is there and has no answer yet), `answered` or `blocked`
 * (a RESULT or BLOCK has been sent for it), `unknown` (no such job from this machine, also for a job another machine sent).
 */
export const FLEET_JOB_STATES = ['held', 'answered', 'blocked', 'unknown'] as const
export const FleetJobState = z.enum(FLEET_JOB_STATES)
export type FleetJobStateT = z.infer<typeof FleetJobState>
/** The most jobs one status request or report carries. */
export const FLEET_STATUS_JOBS_MAX = 20
/**
 * One job in a report. `state` is read as an open string, not as FleetJobState: a value a newer machine adds degrades that one
 * entry (the reader skips it), never the whole frame.
 */
export const FleetJobStatus = z.strictObject({ job: FleetJobId, state: z.string().min(1).max(32) })
export type FleetJobStatusT = z.infer<typeof FleetJobStatus>
/**
 * How far a chain of fleet TASKs may go: a TASK sent while working on a fleet message carries that message's chain plus one, and
 * one past this is refused (an A to B to A loop stops here). Shorter than PEER_CHAIN_MAX, which an answer may still reach.
 */
export const FLEET_CHAIN_MAX = 4
/**
 * The permission modes a fleet TASK may name as the caller's limit, narrowest first, except that plan (read-only) and dontAsk (runs
 * allowlisted edits and commands) are not comparable: either against the other is refused. The sender's own mode, declared; the
 * receiver runs the job at the narrower of this and its own, never wider. Any other word is refused, not guessed.
 */
export const FLEET_MODES = ['plan', 'dontAsk', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const
export const FleetMode = z.enum(FLEET_MODES)
export type FleetModeT = z.infer<typeof FleetMode>

// Refused in text: C0 controls except \n \r \t, DEL, C1, and the bidi embeddings/overrides/isolates (U+202A-202E, U+2066-2069), which
// can make text read differently from what it is; the Unicode tag characters (U+E0000-E007F: invisible, yet a model reads them as ASCII,
// "ASCII smuggling") and the interlinear annotation marks (U+FFF9-FFFB). The direction MARKS U+200E, U+200F and U+061C are ALLOWED: right-to-left text
// legitimately carries them, and a mark alone cannot reorder anything. A lone surrogate is refused separately.
const BAD_TEXT_CHARS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}\ufff9-\ufffb]/u
// Text that shows nothing: whitespace plus zero-width and format characters.
// Also invisible fill: direction marks alone, Hangul/Mongolian fillers, combining grapheme joiner, soft hyphen, invisible operators, VS16.
const BLANK_TEXT = /^(?:[\s\u200b-\u200f\u061c\u2060-\u2064\ufeff\u3164\u180e\u00ad]|\u034f|\ufe0f)*$/

export const peerTextBytes = (s: string): number => new TextEncoder().encode(s).length

/**
 * The webhook BODY. Unknown keys are refused. `chain` and `from_peer_task` are the SENDER's claims and nothing more: the receiver
 * computes its own. Its chain is at least the stored chain of the message `in_reply_to` names, plus 1, and "this came from a peer"
 * is set on receipt, never read from the flag. P2 (relay) and P3 (bridge) enforce that. Any later normalisation of `text` (NFC, NFKC)
 * must re-run the character and byte checks AFTER normalising: NFKC can turn an allowed character into a refused one and grow the byte count. `id` equals the webhook-id header (the relay checks they match).
 * `in_reply_to` equal to `id` is refused: a message cannot answer itself.
 */
export const PeerMessage = z
  .strictObject({
    v: z.literal(1),
    id: PeerMessageId,
    /** The sender's own name for itself. Shown only; the receiver trusts its configured connection name, not this. */
    from: PeerName,
    label: PeerLabel.optional(),
    text: z
      .string()
      .refine((t) => !BLANK_TEXT.test(t), { message: 'text is empty' })
      .refine((t) => !BAD_TEXT_CHARS.test(t), { message: 'text has a control or bidi character' })
      .refine((t) => wellFormed(t) === t, { message: 'text has a lone surrogate' })
      .refine((t) => peerTextBytes(t) <= PEER_TEXT_MAX_BYTES, { message: `text is over ${PEER_TEXT_MAX_BYTES} bytes` }),
    in_reply_to: PeerMessageId.optional(),
    chain: z.number().int().min(0).max(PEER_CHAIN_MAX),
    /** True when the send happened while working on something a peer asked for (the no-chaining rule). */
    from_peer_task: z.boolean(),
    sent_at: IsoTs,
    /** `fleet`: a message between fleet machines. Absent: an ordinary linked-agent message. */
    kind: z.enum([PEER_KIND_FLEET, PEER_KIND_FLEET_STATUS]).optional(),
    /**
     * A fleet job's id (`fj_...`), made by the sender of the TASK. The receiver keeps one job per id, so a TASK sent again is
     * one job. A RESULT or BLOCK carries the id of the job it answers.
     */
    job: FleetJobId.optional(),
    /**
     * A fleet TASK only: the permission mode the calling session runs in (its limit). The receiver can only narrow it further with its
     * own mode (peer/fleet-mode.ts); it never widens. A TASK without one is from an older sender and is refused on arrival.
     */
    mode_limit: FleetMode.optional(),
    /** Only on a `fleet_status` request: the jobs the sender asks about. */
    jobs: z.array(FleetJobId).min(1).max(FLEET_STATUS_JOBS_MAX).optional(),
    /** Only on a `fleet_status` report: what the far machine knows of each job asked. */
    job_states: z.array(FleetJobStatus).min(1).max(FLEET_STATUS_JOBS_MAX).optional(),
  })
  .refine((m) => m.in_reply_to !== m.id, { path: ['in_reply_to'], message: 'a message cannot reply to itself' })
  .refine((m) => (m.kind === PEER_KIND_FLEET) === (m.job !== undefined), {
    path: ['job'],
    message: 'a fleet message needs a job id, and only a fleet message has one',
  })
  .refine((m) => m.mode_limit === undefined || (m.kind === PEER_KIND_FLEET && m.label === 'TASK'), {
    path: ['mode_limit'],
    message: 'only a fleet TASK carries a mode limit',
  })
  .refine((m) => m.kind !== PEER_KIND_FLEET || m.label !== undefined, {
    path: ['label'],
    message: 'a fleet message is a TASK, RESULT or BLOCK',
  })
  .refine((m) => m.kind !== PEER_KIND_FLEET_STATUS || m.label === undefined, {
    path: ['label'],
    message: 'a job-status message has no label',
  })
  .refine((m) => m.kind !== PEER_KIND_FLEET_STATUS || (m.jobs === undefined) !== (m.job_states === undefined), {
    path: ['jobs'],
    message: 'a job-status message is a request (jobs) or a report (job_states), not both and not neither',
  })
  .refine((m) => m.kind === PEER_KIND_FLEET_STATUS || (m.jobs === undefined && m.job_states === undefined), {
    path: ['jobs'],
    message: 'only a job-status message has jobs or job states',
  })
export type PeerMessageT = z.infer<typeof PeerMessage>

export const parsePeerMessage = (raw: unknown) => PeerMessage.safeParse(raw)

/**
 * One configured peer (AgentConfig.peers). The signing SECRET is never here: the bridge keeps it in its SecretStore. The URL may
 * carry a path token, so `peers` is device-hidden (stripDeviceHidden): phones and the web app never see it.
 */
export const PeerConfig = z.object({
  name: PeerName,
  url: HttpsUrl.refine((u) => u.startsWith('https:'), { message: 'a peer URL must be https' }),
  daily_cap: z.number().int().min(1).max(PEER_DAILY_CAP_MAX).default(PEER_DAILY_CAP_DEFAULT),
  /**
   * A fleet link: the other install is another machine of the same owner's fleet. Only on such a link may a fleet lead send
   * (`fleet_send`), and only on such a link is a fleet message taken. Set by the owner at the computer, in config.json, on both
   * machines (`peers` is never the agent's to write). Absent, or anything but `true`: not fleet.
   */
  fleet: z.literal(true).optional().catch(undefined),
})
export type PeerConfigT = z.infer<typeof PeerConfig>

// ---- the Mac's setup of a peer inbox on its own relay (relay routes POST/GET /bridge/peers, DELETE /bridge/peers/:name,
// POST /bridge/peers/:name/rotate; bridge-signed only, the app API refuses `peer`) -------------------------------------

/** `daily_cap`: how many messages this peer may land per UTC day (default PEER_DAILY_CAP_DEFAULT). */
export const PeerCreate = z.strictObject({
  name: PeerName,
  daily_cap: z.number().int().min(1).max(PEER_DAILY_CAP_MAX).optional(),
})
export type PeerCreateT = z.infer<typeof PeerCreate>

/** The only time the secret is shown: the owner hands `inbox_url` and `secret` to the other install. The relay keeps an encrypted copy. */
export const PeerCreated = z.strictObject({ conn_id: ConnId, inbox_url: HttpsUrl, secret: z.string().min(1).max(200) })
export type PeerCreatedT = z.infer<typeof PeerCreated>

/** A peer inbox as listed. There is no secret field. `received_today` counts the UTC day. */
export const PeerRow = z.strictObject({
  conn_id: ConnId,
  name: PeerName,
  daily_cap: z.number().int().min(1).max(PEER_DAILY_CAP_MAX),
  created_at: IsoTs,
  received_today: z.number().int().min(0),
})
export const PeerList = z.array(PeerRow).max(PEER_MAX)

/** The new secret, shown once. The old one keeps working for 24 hours. */
export const PeerRotated = z.strictObject({ secret: z.string().min(1).max(200) })
export const PeerDeleted = z.strictObject({ ok: z.literal(true) })
