// The named operations a `talos-app` command can ask the live bridge to do over hub.sock (R0754 step 1). The bridge's one Ed25519
// key signs every call to the relay; a CLI command no longer loads that key, it asks the bridge, which signs. There is NO op that
// signs bytes it is handed, none that rotates a key, and none that returns private key material: each op below is one fixed call
// to the relay with arguments checked here, except `slack_bot_token` (#1812), which is not a relay call: it hands a Slack bot token
// to the bridge's secret store (slack-bots.ts) and answers with one fixed sentence. The token is in that op's arguments and nowhere
// else: it is never in an answer, a refusal or a log line.
//
// Who may ask is decided by the hub (hub/server.ts `onCli`): the same socket as a main-session hook (0600 in a 0700 folder, the
// bridge must be live), and a line that names a thread, a pid or a nonce is refused, so no op runs "as" a thread session. Nothing
// in an op's arguments can name another identity than the CLI command could already use: the reply frame is the agent's, never
// `system`; a share link binds only to a device pinned in devices.json; a device is revoked at the relay only after the owner's
// command has marked it revoked here.
import {
  ConnId,
  DeviceId,
  type Frame,
  MAX_FRAME_BYTES,
  type MessageAttachmentT,
  newUlid,
  PeerName,
  parseFrame,
  ShareTokenId,
  ThreadId,
} from '@talos-app/protocol'
import { z } from 'zod'
import type { RelayCalls } from './cli-link.ts'
import { jobPostNote } from './clock-meta.ts'
import type { DeviceStore } from './devices.ts'
import { workerReplyProblem } from './hub/worker-fence.ts'
import type { PublicKeyInfo } from './keys.ts'
import { MediaError, type UploadOptions } from './media.ts'
import { RemovalOwedError } from './owed-removals.ts'
import { type RelayHttp, RelayHttpError } from './relay-http.ts'
import { isDoneSentence } from './slack-bots.ts'
import { RelayRejectedError } from './transport.ts'

/**
 * The line on hub.sock. A thread session proves itself with `thread_id`, `pid` and `nonce` together, as its hooks do; with them it
 * may only post into its own thread. Without them the caller is Main, as a main-session hook is.
 */
export const CliLine = z.looseObject({
  t: z.literal('cli'),
  id: z.string().min(1).max(64),
  op: z.string().min(1).max(40),
  args: z.record(z.string(), z.unknown()).default({}),
  thread_id: ThreadId.optional(),
  pid: z.number().int().positive().optional(),
  nonce: z.string().min(16).max(64).optional(),
  /** The command ran from a real terminal (the same flag agent-cli.ts judges by). The caller says so; a faked tty is accepted there too. */
  terminal: z.boolean().optional(),
})

export type CliResult =
  | {
      t: 'cli_result'
      id: string
      ok: true
      data?: unknown /** A notice the command prints; it was let through. */
      warning?: string
    }
  | {
      t: 'cli_result'
      id: string
      ok: false
      code: string
      message: string
      warning?: string
      /** The relay's own refusal, so the command can say why (a 401 gets the clock and key hints). */
      relay?: { status: number; message: string; detail?: string; server_date?: number }
    }

/** What the ops need from the live bridge. */
export type CliOpDeps = {
  http: Omit<RelayCalls, 'revokeDevice' | 'createLinkInbox'> & Pick<RelayHttp, 'getPeerLink'>
  devices: Pick<DeviceStore, 'list'>
  /** The bridge's own key, public half; undefined when the bridge has none. */
  keyInfo(): PublicKeyInfo | undefined
  /** "Lock Talos settings" is on (read live). */
  settingsLocked(): boolean
  /** Set when the line carried a thread session's proof: its thread, and what the hub's fence says about a frame it sends. */
  caller?: { thread: string; frameProblem(f: Frame): { code: string; message: string } | undefined }
  now(): number
  /** Tells the relay a device is removed; one it does not take now is remembered (owed-removals.ts). */
  revokeDevice: RelayHttp['revokeDevice']
  /** The line said it came from a real terminal. */
  terminal?: boolean
  /** The process at the other end of the socket carries an agent session's environment (hub/peer-agent.ts); absent = not known. */
  peerIsAgent?: () => boolean
  /** The owner's line for a link that lets a device send to Talos (share/notice.ts). */
  shareMade?: (id: string, label: string) => void
  shareRevoked?: (id: string) => void
  /** Keeps a note for the agent to read with the owner's next message (`agent_later:<id>`, context.ts). */
  noteForAgent?: (messageId: string, text: string) => void
  /**
   * The rest of the CLI's agent rules for this op (the settings lock for a device, the outside-text rule, the device his latest message
   * came from), judged by the bridge from its own records; a refusal is the CLI's own line. Undefined for an op they do not cover.
   */
  parity?(
    op: string,
    args: Record<string, unknown>,
    o: { warn: (line: string) => void; terminal?: boolean },
  ): { code: string; message: string } | undefined
  /** A reply's thread problem (unknown or archived), in the words the reply tool uses; undefined when fine. */
  threadProblem(thread: string): string | undefined
  /** Reads a local file and uploads it as the bridge does for its own agent (a command-line `codex` attaching what Codex made). */
  uploadFile(path: string, o: UploadOptions): Promise<MessageAttachmentT>
  /** Sends a durable frame the way the bridge sends its own (socket and outbox, or HTTP). */
  sendDurable(frame: Frame): Promise<{ state: 'acked' | 'queued'; seq?: number }>
  /** Closes the bridge's own browser for a while (browser/view.ts); absent = this bridge runs none. */
  restBrowser?(): Promise<boolean>
  /** Starts a browser `restBrowser` closed. */
  wakeBrowser?(): void
  /** Asks the threads at rest to park, and names the ones that wait for the owner's answer (memory-rest.ts). */
  restThreads?(): string[]
  /** The Slack bot tokens (slack-bots.ts): set by the live main bridge; absent = `slack_bot_token` is refused. */
  slackBots?: Pick<import('./slack-bots.ts').SlackBots, 'setToken' | 'removeToken'>
}

export const LAST_DEVICE = "That's the last approved device, so removing it would lock the owner out of Talos."
export const PEERS_LOCKED =
  "The settings lock is on, so this can't change peers. Turn the lock off in Settings, or use the app."
const NOT_IN_THREAD_SESSION = "This isn't available in a thread session."

class OpRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const Str = (max: number) => z.string().min(1).max(max)
const none = z.strictObject({})

type Op = { args: z.ZodType; run(d: CliOpDeps, a: never): Promise<unknown> | unknown; peers?: true }
/** `peers`: it changes the linked agents, so "Lock Talos settings" refuses it (the CLI's rule for an agent, kept inside the bridge). */
const op = <S extends z.ZodType>(
  args: S,
  run: (d: CliOpDeps, a: z.infer<S>) => Promise<unknown> | unknown,
  flags: { peers?: true } = {},
): Op => ({ args, run: run as Op['run'], ...flags })

/** The names, and nothing else, a `cli` line can ask for. A test pins this list: a new op is a decision, not an accident. */
export const CLI_OPS: Record<string, Op> = {
  digest: op(z.strictObject({ since: Str(40).optional() }), (d, a) => d.http.getDigest(a.since)),
  devices_revoke: op(z.strictObject({ id: DeviceId }), async (d, a) => {
    // the owner's command marks the device revoked in devices.json first; the relay is told only about a device that is
    const dev = d.devices.list().find((x) => x.id === a.id)
    if (!dev?.revoked_at)
      throw new OpRefusal(
        'not_revoked_here',
        `${a.id} is not marked revoked on this computer, so the relay was not told.`,
      )
    // never the last approved device, whoever asks, lock or not: it would lock the owner out
    if (!d.devices.list().some((x) => x.id !== a.id && x.pinned_at && !x.revoked_at))
      throw new OpRefusal('last_device', LAST_DEVICE)
    try {
      return await d.revokeDevice(a.id)
    } catch (e) {
      if (e instanceof RemovalOwedError) throw new OpRefusal('removal_owed', e.message)
      throw e
    }
  }),
  bug_requeue: op(z.strictObject({ id: Str(80) }), (d, a) => d.http.requeueBugReport(a.id)),
  share_mint: op(z.strictObject({ label: Str(120), device_id: DeviceId, files: z.boolean() }), async (d, a) => {
    const dev = d.devices.list().find((x) => x.id === a.device_id)
    if (!dev?.pinned_at || dev.revoked_at)
      throw new OpRefusal('device_not_pinned', `${a.device_id} is not a pinned device on this computer.`)
    const made = await d.http.createShareToken({
      label: a.label,
      device_id: a.device_id,
      scopes: a.files ? ['text', 'files'] : ['text'],
    })
    d.shareMade?.(made.token.id, a.label)
    return made
  }),
  share_revoke: op(z.strictObject({ id: ShareTokenId }), async (d, a) => {
    const revoked = await d.http.revokeShareToken(a.id)
    if (revoked) d.shareRevoked?.(a.id)
    return { revoked }
  }),
  peer_create: op(
    z.strictObject({
      name: PeerName,
      daily_cap: z.number().int().min(1).max(1_000_000).optional(),
      for_link: z.literal(true).optional(),
    }),
    async (d, a) => {
      const made = await d.http.createPeer({ name: a.name, ...(a.daily_cap ? { daily_cap: a.daily_cap } : {}) })
      // The link-code exception must never give the caller a manual credential.
      return a.for_link ? { conn_id: made.conn_id } : made
    },
    { peers: true },
  ),
  peer_list: op(none, (d) => d.http.listPeers()),
  peer_delete: op(
    z.strictObject({ name: PeerName }),
    async (d, a) => {
      await d.http.deletePeer(a.name)
      return {}
    },
    { peers: true },
  ),
  peer_link_mint: op(z.strictObject({ name: PeerName }), (d, a) => d.http.mintPeerLink(a.name), { peers: true }),
  peer_link_get: op(z.strictObject({ name: PeerName }), (d, a) => d.http.getPeerLink(a.name), { peers: true }),
  peer_rotate: op(z.strictObject({ name: PeerName }), (d, a) => d.http.rotatePeer(a.name), { peers: true }),
  // `talos-app browser rest` (#2115): the app, before an update on a Mac short of memory. Not a relay call: the bridge closes its
  // own browser politely and keeps it closed for a while. `rested: false`: no browser to close, the owner is looking at it, or a card waits
  // for his answer (the page it is about may be open there).
  browser_rest: op(none, async (d) => ({ rested: (await d.restBrowser?.()) ?? false })),
  // `talos-app browser wake`: the update was put off, so a schedule finds the browser again.
  browser_wake: op(none, async (d) => {
    d.wakeBrowser?.()
    return {}
  }),
  // `talos-app threads rest` (#2115): the same moment. `waiting`: the threads with something open for the owner, which nothing may park.
  threads_rest: op(none, async (d) => ({ waiting: d.restThreads?.() ?? [] })),
  // `talos-app slack bot-token <connection> [--remove]` (#1812): the one op that is not a relay call. The token is read from the
  // terminal by the command and arrives here in `token`; the bridge checks it with Slack and the relay and keeps it in its secret
  // store. The answer is one fixed sentence; whatever the service throws is replaced here, so no error text can carry the token.
  slack_bot_token: op(
    z
      .strictObject({ connection: ConnId, token: Str(512).optional(), remove: z.literal(true).optional() })
      .refine((a) => (a.token === undefined) !== (a.remove === undefined), 'give a token, or remove: true, not both'),
    async (d, a) => {
      if (!d.slackBots) throw new OpRefusal('not_available', 'This bridge cannot keep Slack bot tokens.')
      // the owner's, typed at a terminal (as agent-cli.ts judges): a line without the flag, or from an agent's process, is refused
      if (d.terminal !== true || d.peerIsAgent?.() === true)
        throw new OpRefusal(
          'not_terminal',
          'A Slack bot token is entered by you, at a terminal: run talos-app slack bot-token yourself.',
        )
      try {
        const say =
          a.remove === true
            ? await d.slackBots.removeToken(a.connection)
            : await d.slackBots.setToken(a.connection, a.token as string)
        return { say, ok: isDoneSentence(say) }
      } catch {
        throw new OpRefusal('failed', 'That did not work. Nothing was changed.')
      }
    },
  ),
  // A file for a CLI `codex` or `post` message: the bridge reads and uploads it. The path is judged by the same rules as for a
  // message the bridge's own agent sends (absolute, a regular file, under 50 MB, never a protected file such as a key or .env).
  media_put: op(
    z.strictObject({
      path: Str(4096),
      role: z.enum(['attachment', 'voice_reply']).optional(),
      name: Str(200).optional(),
      mime: Str(100).optional(),
      kind: z.enum(['image', 'audio', 'voice_note', 'video', 'file', 'html']).optional(),
      thumbnail: z.boolean().optional(),
    }),
    async (d, a) => {
      const { path, ...o } = a
      try {
        return await d.uploadFile(path, o)
      } catch (e) {
        if (e instanceof MediaError) throw new OpRefusal('bad_file', e.message)
        throw e
      }
    },
  ),
  // A CLI `post` or `codex`: the agent's own message, built by the reply tool in the CLI process and sent here. The same checks a
  // thread session's post gets, minus its thread proof: an agent message, text or file, `via: headless`, in a thread that
  // exists and is not archived. It can never be a system row (the app's own voice) or carry a field the reply tool does not set.
  reply: op(z.strictObject({ frame: z.record(z.string(), z.unknown()) }), async (d, a) => {
    if (JSON.stringify(a.frame).length > MAX_FRAME_BYTES) throw new OpRefusal('too_large', 'frame too large')
    const p = parseFrame(a.frame, { direction: 'bridge_to_relay' })
    if (!p.ok) throw new OpRefusal('bad_frame', p.message)
    if (p.frame.type !== 'reply') throw new OpRefusal('bad_frame', 'only a reply can be sent this way')
    // the caller never picks the time: the bridge stamps it, as the command's own tool did
    const f = { ...p.frame, message: { ...p.frame.message, created_at: new Date(d.now()).toISOString() } }
    const fenced = d.caller?.frameProblem(f)
    if (fenced) throw new OpRefusal(fenced.code, fenced.message)
    if (f.message.author !== 'agent') throw new OpRefusal('bad_frame', 'only agent messages')
    if (f.message.via !== 'headless') throw new OpRefusal('bad_frame', 'a command-line message is via "headless"')
    const why = workerReplyProblem(f.message)
    if (why) throw new OpRefusal('bad_frame', why)
    if (!ThreadId.safeParse(f.message.thread_id).success) throw new OpRefusal('bad_frame', 'not a thread id')
    const tp = d.threadProblem(f.message.thread_id)
    if (tp) throw new OpRefusal('bad_thread', tp)
    // looked at before the send: the command at the other end can be gone after it
    const job = !d.caller && d.peerIsAgent?.() === false
    let sent: Awaited<ReturnType<typeof d.sendDurable>>
    try {
      sent = await d.sendDurable(f)
    } catch (e) {
      if (e instanceof RelayRejectedError) throw new OpRefusal(e.code, e.message)
      throw e
    }
    // A job's post (the kit's morning brief) is not written by the agent: it reads it with the owner's next message, so "do the second one" has a list behind it.
    // A command the agent itself runs (a thread session's proof, or an agent's environment) is its own words and is not noted.
    if (job && f.message.text) d.noteForAgent?.(f.message.id, jobPostNote(f.message.text))
    return sent
  }),
}

/**
 * Runs one op. Never throws: every failure is an answer the command can print. A notice the parity rules raise (the op was let
 * through with a warning) rides on the answer, ok or not, so the command prints it either way.
 */
export async function runCliOp(d: CliOpDeps, id: string, opName: string, rawArgs: unknown): Promise<CliResult> {
  let warning: string | undefined
  const r = await runOne(d, id, opName, rawArgs, (l) => {
    warning = l
  })
  return warning ? { ...r, warning } : r
}

async function runOne(
  d: CliOpDeps,
  id: string,
  opName: string,
  rawArgs: unknown,
  noteWarning: (line: string) => void,
): Promise<CliResult> {
  const fail = (code: string, message: string): CliResult => ({
    t: 'cli_result',
    id,
    ok: false,
    code,
    message: message.slice(0, 300),
  })
  if (!Object.hasOwn(CLI_OPS, opName)) return fail('unknown_op', `the bridge has no operation "${opName.slice(0, 40)}"`)
  const o = CLI_OPS[opName] as Op
  const a = o.args.safeParse(rawArgs)
  if (!a.success) return fail('bad_args', `${opName}: ${a.error.issues[0]?.message ?? 'the arguments are not right'}`)
  if (d.caller && opName !== 'reply') return fail('not_available', NOT_IN_THREAD_SESSION)
  if (o.peers && d.settingsLocked()) return fail('settings_locked', PEERS_LOCKED)
  const par = d.parity?.(opName, a.data as Record<string, unknown>, {
    warn: noteWarning,
    ...(d.terminal ? { terminal: true } : {}),
  })
  if (par) return fail(par.code, par.message)
  if (!d.keyInfo()) return fail('no_key', 'The bridge has no key. Run: talos-app init --relay-url <url>.')
  try {
    const data = await o.run(d, a.data as never)
    return { t: 'cli_result', id, ok: true, ...(data !== undefined ? { data } : {}) }
  } catch (e) {
    if (e instanceof OpRefusal) return fail(e.code, e.message)
    if (e instanceof RelayHttpError)
      return {
        t: 'cli_result',
        id,
        ok: false,
        code: 'relay',
        message: e.message.slice(0, 300),
        relay: {
          status: e.status,
          message: e.message.slice(0, 300),
          ...(e.detail ? { detail: e.detail.slice(0, 300) } : {}),
          ...(e.serverDate !== undefined ? { server_date: e.serverDate } : {}),
        },
      }
    return fail('failed', (e as Error).message)
  }
}

export const newCliId = () => `c_${newUlid()}`
