// The one table of what each frame type is allowed to do, and every frame set the relay, the bridge, the apps and the test
// relay used to keep by hand, read off it. A new frame in `frameSchemas` without a row here is a type error, so no frame
// ships with its rules unwritten; a new rule is one column, not a list in each package.
//
// Columns:
//   dirs          the hops it may travel (a frame on a hop not listed is refused as bad_frame)
//   signed        'owner' = an owner frame (device + osig), 'owner_read' = a signed read the relay checks the device of and the
//                 Mac verifies, but not an OWNER_FRAME_TYPES member (its Mac handler differs), 'other' = carries some other
//                 signature (the Mac's hello, attestation or sign-in code, the push action)
//   durable       the relay stores it, stamps a relay.seq and acks it
//   consume       'delivery' = the Mac acks `consumed` once it pushed the frame into Claude; 'result' = once it recorded the
//                 frame's result; either way the relay keeps it until then
//   pairing       'in' / 'out' / 'both': an app socket the Mac has not pinned yet may send / be sent it
//   ephemeral     never stored, replayed or acked by seq: answered to the asking socket ('schedule', 'read', 'term', 'browser', 'app')
//   family        the feature a group of frames belongs to (the per-feature exports below read it)
//   live          false = listed, but neither the relay nor the Mac handles it yet: the relay takes it and drops it
//   toApps        a frame from the Mac that goes to every app the Mac has pinned
//   showsPerson   an app frame that shows a person at the device ("last used")
//   code          carries an error `code` a newer peer may extend
//   handlersFirst the relay's module handler writes it before the relay acks
//   mustHearNo    the owner already believes it went through (the relay acked it, or the tap was answered "done"), so the
//                 Mac's refusal of it is final only once the relay has it
//
// Where the hand-kept lists disagreed, this table keeps what the running relay and Mac do:
//  - DURABLE_FRAME_TYPES left out session.control, thread.session.control, agent.recover, plugin.add.request and
//    the three results, but the hub stores and acks them (BRIDGE_STORED, CONSUMABLE): durable is true for them.
//  - SESSION_CONSUMABLE / SESSION_DURABLE listed session.spawn, which the relay and the Mac both ignore (they fail closed):
//    its row keeps the protocol's rules and says `live: false`; every set the relay and the Mac read leaves it out.
//  - SIGNED_FRAME_TYPES (read off the schemas) had six that OWNER_FRAME_TYPES lacks: hello, attest.response, native.act, agent.signin_result
//    ('other') and history.request, media.fetch ('owner_read'). Both exports keep their meaning.
//  - The test relay's OWNER_FRAMES (4 types) was a short copy of the owner frames the hub dedupes by id; it now follows the
//    table, and so do its device check (the hub checks only signed frames), its fan-out (session.list reached the apps in the
//    hub and not in the fake; history.page is answered to the asker only in the hub) and its pairing sets.
import type { FrameType } from './frames.ts'

export type Direction = 'app_to_relay' | 'relay_to_app' | 'bridge_to_relay' | 'relay_to_bridge'
const A2R = 'app_to_relay'
const R2A = 'relay_to_app'
const B2R = 'bridge_to_relay'
const R2B = 'relay_to_bridge'

export type FrameFamily =
  | 'schedule'
  | 'heartbeat'
  | 'session'
  | 'thread_session'
  | 'agent_recover'
  | 'plugin_add'
  | 'quiet_lines'
  | 'thread_commands'
  | 'reply_partial'
  | 'v2_read'
  | 'app'
  | 'term'
  | 'browser'

export type FrameRow = {
  dirs: readonly Direction[]
  signed: null | 'owner' | 'owner_read' | 'other'
  durable: boolean
  consume: 'none' | 'delivery' | 'result'
  pairing: 'none' | 'in' | 'out' | 'both'
  ephemeral: null | 'schedule' | 'read' | 'term' | 'browser' | 'app' | 'card_code'
  family: null | FrameFamily
  live: boolean
  toApps: boolean
  showsPerson: boolean
  code: boolean
  handlersFirst: boolean
  mustHearNo: boolean
}

const DEFAULTS = {
  signed: null,
  durable: false,
  consume: 'none',
  pairing: 'none',
  ephemeral: null,
  family: null,
  live: true,
  toApps: false,
  showsPerson: false,
  code: false,
  handlersFirst: false,
  mustHearNo: false,
} as const
type Defaults = typeof DEFAULTS
type Merge<R> = {
  [K in keyof Defaults | keyof R]: K extends keyof R ? R[K] : K extends keyof Defaults ? Defaults[K] : never
}
const row = <const R extends Partial<FrameRow> & { dirs: readonly Direction[] }>(r: R): Merge<R> =>
  ({ ...DEFAULTS, ...r }) as unknown as Merge<R>

export const FRAME_TABLE = {
  challenge: row({ dirs: [R2B] }),
  hello: row({ dirs: [A2R, B2R], signed: 'other', pairing: 'in' }),
  ready: row({ dirs: [R2A, R2B], pairing: 'out' }),
  ping: row({ dirs: [A2R, R2A, B2R, R2B], pairing: 'both' }),
  pong: row({ dirs: [A2R, R2A, B2R, R2B], pairing: 'both' }),
  ack: row({ dirs: [R2A, B2R, R2B], pairing: 'out' }),
  'replay.request': row({ dirs: [B2R] }),
  error: row({ dirs: [A2R, R2A, B2R, R2B], pairing: 'out', code: true }),
  message: row({
    dirs: [A2R, R2B],
    signed: 'owner',
    durable: true,
    consume: 'delivery',
    showsPerson: true,
    mustHearNo: true,
  }),
  'message.stored': row({ dirs: [R2A] }),
  transcript: row({ dirs: [R2A, B2R], durable: true, toApps: true }),
  reply: row({ dirs: [R2A, B2R], durable: true, toApps: true }),
  receipt: row({ dirs: [R2A, B2R], toApps: true }),
  status: row({ dirs: [R2A, B2R], toApps: true }),
  presence: row({ dirs: [R2A], pairing: 'out' }),
  'card.create': row({ dirs: [R2A, B2R], durable: true, toApps: true }),
  'card.resolve': row({
    dirs: [A2R, R2B],
    signed: 'owner',
    durable: true,
    consume: 'delivery',
    showsPerson: true,
    mustHearNo: true,
  }),
  'card.update': row({ dirs: [R2A, B2R], durable: true, toApps: true }),
  // a pairing code, once, to the one app socket that approved the card (core/hub-bridge-frames.ts): never stored, replayed or pushed
  'card.code': row({ dirs: [R2A, B2R], ephemeral: 'card_code' }),
  'hook.event': row({ dirs: [R2B], durable: true, consume: 'delivery' }),
  'hook.digest': row({ dirs: [R2B], durable: true, consume: 'delivery' }),
  'inbox.item': row({ dirs: [R2A], durable: true }),
  'inbox.update': row({ dirs: [A2R, R2A, B2R], durable: true, toApps: true, handlersFirst: true }),
  'thread.upsert': row({ dirs: [R2A, B2R], durable: true, toApps: true }),
  'thread.archive': row({ dirs: [R2A, B2R], durable: true, toApps: true }),
  'thread.read': row({ dirs: [A2R, R2A] }),
  'thread.unread': row({ dirs: [A2R, R2A], showsPerson: true }),
  'thread.done': row({ dirs: [A2R], showsPerson: true }),
  // the owner began to type into a sleeping thread (frames-thread-warm.ts): passed to a connected Mac, never stored or answered
  'thread.warm': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', showsPerson: true }),
  'thread.sleep': row({ dirs: [A2R, R2A], showsPerson: true }),
  'config.sync': row({ dirs: [R2A, B2R], durable: true, toApps: true }),
  'config.patch': row({ dirs: [A2R, R2B], signed: 'owner', durable: true, showsPerson: true }),
  'catchup.batch': row({ dirs: [R2A] }),
  'catchup.reset': row({ dirs: [R2A] }),
  'catchup.request': row({ dirs: [A2R] }),
  'catchup.summary': row({ dirs: [R2A] }),
  'catchup.snapshot': row({ dirs: [R2A] }),
  'history.request': row({ dirs: [A2R, R2B], signed: 'owner_read', ephemeral: 'read' }),
  'history.page': row({ dirs: [R2A, B2R], ephemeral: 'read' }),
  'media.fetch': row({ dirs: [A2R, R2B], signed: 'owner_read', ephemeral: 'read' }),
  'media.ready': row({ dirs: [R2A] }),
  visibility: row({ dirs: [A2R], pairing: 'in', showsPerson: true }),
  'device.enrolled': row({ dirs: [R2B], durable: true }),
  'device.pinned': row({ dirs: [R2A, B2R], durable: true, pairing: 'out', toApps: true }),
  'device.revoked': row({ dirs: [R2B], durable: true }),
  'attest.request': row({ dirs: [R2B] }),
  'attest.response': row({ dirs: [B2R], signed: 'other' }),
  'schedules.list': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'schedule', family: 'schedule' }),
  'schedules.snapshot': row({ dirs: [R2A, B2R], ephemeral: 'schedule', family: 'schedule' }),
  'schedule.get': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'schedule', family: 'schedule' }),
  'schedule.detail': row({ dirs: [R2A, B2R], ephemeral: 'schedule', family: 'schedule' }),
  'schedule.patch': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'schedule', family: 'schedule' }),
  'schedule.run_now': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'schedule', family: 'schedule' }),
  'schedule.control': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'schedule', family: 'schedule' }),
  'schedule.status': row({ dirs: [R2A, B2R], ephemeral: 'schedule', family: 'schedule' }),
  'heartbeat.test': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'schedule', family: 'heartbeat' }),
  'heartbeat.test_result': row({ dirs: [R2A, B2R], ephemeral: 'schedule', family: 'heartbeat' }),
  'session.state': row({ dirs: [R2A, B2R], family: 'session', toApps: true }),
  'session.inventory': row({ dirs: [R2A, B2R], family: 'session', toApps: true }),
  // one SDK thread's own `/` list: sent live to the apps whose hello listed session-thread-commands/1 (core/hub-bridge-frames.ts), never stored
  'session.thread_inventory': row({ dirs: [R2A, B2R], family: 'thread_commands' }),
  'session.control': row({ dirs: [A2R, R2B], signed: 'owner', durable: true, consume: 'result', family: 'session' }),
  'session.control.result': row({ dirs: [R2A, B2R], durable: true, family: 'session', toApps: true, code: true }),
  'session.list': row({ dirs: [R2A, B2R], family: 'session', toApps: true }),
  'session.spawn': row({
    dirs: [A2R, R2B],
    signed: 'owner',
    durable: true,
    consume: 'result',
    family: 'session',
    live: false,
  }),
  'thread.session.control': row({
    dirs: [A2R, R2B],
    signed: 'owner',
    durable: true,
    consume: 'result',
    family: 'thread_session',
  }),
  'agent.recover': row({
    dirs: [A2R, R2B],
    signed: 'owner',
    durable: true,
    consume: 'result',
    family: 'agent_recover',
  }),
  'agent.recover.result': row({ dirs: [R2A, B2R], durable: true, family: 'agent_recover', toApps: true, code: true }),
  'plugin.add.request': row({
    dirs: [A2R, R2B],
    signed: 'owner',
    durable: true,
    consume: 'result',
    family: 'plugin_add',
  }),
  'plugin.add.result': row({ dirs: [R2A, B2R], durable: true, family: 'plugin_add', toApps: true }),
  'quiet.lines': row({ dirs: [R2A, B2R], family: 'quiet_lines' }),
  // the agent's reply so far: sent live to the visible apps that listed reply-partial/1 (core/hub-bridge-frames.ts), never stored or replayed
  'reply.partial': row({ dirs: [R2A, B2R], family: 'reply_partial' }),
  'workers.status': row({ dirs: [R2A, B2R], family: 'thread_session', toApps: true }),
  'session.agents': row({ dirs: [R2A, B2R], family: 'session', toApps: true }),
  'session.mcp_servers': row({ dirs: [R2A, B2R], family: 'session', toApps: true }),
  'health.beat': row({ dirs: [B2R] }),
  // the end of a dedicated thread's turn: the relay pushes it as a reply and keeps nothing for the apps (turn-push.ts); it acks it
  // itself, as before the table, so it is not durable here
  'turn.push': row({ dirs: [B2R] }),
  // each thread's state for the Lock Screen box (follow.ts): ephemeral, the relay keeps only the latest and tells no app
  'follow.state': row({ dirs: [B2R] }),
  'search.query': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'search.results': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'memory.tree': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'memory.listing': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'memory.read': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'memory.file': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'memory.search': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'memory.results': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'memory.graph': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'memory.graph_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'readiness.request': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'readiness.response': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  mcp_sign_in_start: row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  mcp_sign_in_started: row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  mcp_sign_in_complete: row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  mcp_sign_in_completed: row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'thread.trace.request': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'thread.trace.response': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'speak.request': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'speak.result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'fs.list': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'fs.listing': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'files.list': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'files.listing': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'files.read': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'files.file': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'bug.context': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'bug.context_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'agents_md.read': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'agents_md.write': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'agents_md.file': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'files.put': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'files.put_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  // a folder dropped in the Mac app (frames-files-folder.ts): counted and copied on the Mac, never stored here
  'files.folder': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'files.folder_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'files.sent': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'nyx.connect': row({ dirs: [B2R] }),
  'nyx.callback': row({ dirs: [R2B] }),
  'nyx.read': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'nyx.read_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  // Settings, Other agents (frames-agent-signin.ts): the answer can hold a sign-in link and code, so it goes to the asking socket alone
  'agent.signin': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'agent.signin_result': row({ dirs: [R2A, B2R], signed: 'other', ephemeral: 'read', family: 'v2_read' }),
  'memory.folders': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'memory.roots_set': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'mcp_added.request': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'mcp_added.result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'memory.folders_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  // the owner's sealed password or key for a private card (secret-card.ts): to the Mac and the answer back to the asking socket only,
  // never stored, queued or replayed; the page sends it only while connected
  'secret.give': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'secret.result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  // Settings -> Saved keys: the list, a one-time private field for a replacement, a delete; names and dates only, never a value
  'secret.keys': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'secret.keys_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'voice.local': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'voice.local_result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'waiting.request': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'waiting.result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  // one list the agent made (widgets.ts): asked for or ticked, answered by the Mac, never stored here
  'widget.request': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'read', family: 'v2_read' }),
  'widget.result': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'widget.state': row({ dirs: [R2A, B2R], toApps: true }),
  // ticks from a phone's Home Screen: the relay keeps them by item (core/widgets.ts), so they are never a queued message
  'widget.ticks': row({ dirs: [R2B] }),
  'files.sent_list': row({ dirs: [R2A, B2R], ephemeral: 'read', family: 'v2_read' }),
  'share.item': row({ dirs: [R2B], durable: true, consume: 'delivery' }),
  'problem.item': row({ dirs: [R2B], durable: true, consume: 'delivery' }),
  'peer.message': row({ dirs: [R2B], durable: true, consume: 'delivery' }),
  'native.act': row({ dirs: [R2B], signed: 'other', durable: true, consume: 'delivery', mustHearNo: true }),
  'app.request': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'app', family: 'app' }),
  'app.response': row({ dirs: [R2A, B2R], ephemeral: 'app', family: 'app' }),
  'app.update': row({ dirs: [R2A, B2R], durable: true, family: 'app', toApps: true }),
  'term.open': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'term', family: 'term' }),
  'term.resume': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'term', family: 'term' }),
  'term.close': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'term', family: 'term' }),
  'term.input': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'term', family: 'term' }),
  'term.resize': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'term', family: 'term' }),
  'term.input_ack': row({ dirs: [R2A, B2R], ephemeral: 'term', family: 'term' }),
  'term.ack': row({ dirs: [A2R, R2B], ephemeral: 'term', family: 'term' }),
  'term.opened': row({ dirs: [R2A, B2R], ephemeral: 'term', family: 'term' }),
  'term.key': row({ dirs: [R2A, B2R], ephemeral: 'term', family: 'term' }),
  'term.out': row({ dirs: [R2A, B2R], ephemeral: 'term', family: 'term' }),
  'term.closed': row({ dirs: [R2A, B2R, R2B], ephemeral: 'term', family: 'term' }),
  'browser.open': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'browser', family: 'browser' }),
  'browser.close': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'browser', family: 'browser' }),
  'browser.input': row({ dirs: [A2R, R2B], signed: 'owner', ephemeral: 'browser', family: 'browser' }),
  'browser.ack': row({ dirs: [A2R, R2B], ephemeral: 'browser', family: 'browser' }),
  'browser.frame': row({ dirs: [R2A, B2R], ephemeral: 'browser', family: 'browser' }),
  'browser.tabs': row({ dirs: [R2A, B2R], ephemeral: 'browser', family: 'browser' }),
  'browser.install': row({ dirs: [R2A, B2R], ephemeral: 'browser', family: 'browser' }),
  // the relay says browser.closed itself, both ways (like term.closed): to the page for a lag, and to the Mac when the page's
  // socket has gone, since it cannot sign a browser.close for the owner
  'browser.closed': row({ dirs: [R2A, B2R, R2B], ephemeral: 'browser', family: 'browser' }),
} as const satisfies Record<FrameType, FrameRow>

type Table = typeof FRAME_TABLE
type KeysWith<P> = { [T in keyof Table]: Table[T] extends P ? T : never }[keyof Table]
const entries = Object.entries(FRAME_TABLE) as unknown as ReadonlyArray<readonly [FrameType, FrameRow]>
const where = (f: (r: FrameRow) => boolean): FrameType[] => entries.filter(([, r]) => f(r)).map(([t]) => t)
const dir = (d: Direction) => where((r) => r.dirs.includes(d))

/** The row of a frame type, or undefined for a type this build does not list. */
export function frameRow(type: string): FrameRow | undefined {
  return Object.hasOwn(FRAME_TABLE, type) ? (FRAME_TABLE as Record<string, FrameRow>)[type] : undefined
}

/** Which frame types may travel each hop. */
export const DIRECTION_TYPES: Record<Direction, readonly FrameType[]> = {
  app_to_relay: dir(A2R),
  relay_to_app: dir(R2A),
  bridge_to_relay: dir(B2R),
  relay_to_bridge: dir(R2B),
}

/** Owner (signed) frame types. */
export const OWNER_FRAME_TYPES = where((r) => r.signed === 'owner') as readonly KeysWith<{ signed: 'owner' }>[]
/** Every frame type that carries a signature of any kind. A refused one is a security matter, never "update the app". */
export const SIGNED_FRAME_TYPES: ReadonlySet<string> = new Set(where((r) => r.signed !== null))
/** Frames that are stored by the relay and acked (3.4 "durable" column). */
export const DURABLE_FRAME_TYPES: readonly FrameType[] = where((r) => r.durable && r.live)
/**
 * Relay->bridge frames the bridge turns into a Claude channel notification. These get the second ack stage
 * (`consumed`) and stay in the relay's replay buffer until it arrives.
 */
export const CONSUMABLE_FRAME_TYPES: readonly FrameType[] = where((r) => r.consume === 'delivery')
/** The frame types whose `code` is a WireErrorCode: an unlisted code parses, as 'internal' (protocol audit O5). */
export const CODE_FRAME_TYPES: ReadonlySet<string> = new Set(where((r) => r.code))
/**
 * Frame types an older peer may still send or a relay may still hold (a catch-up, a queue for an offline Mac) after voice
 * input was archived (2026-11-19, docs/archived/voice.md) or Undo was removed. This build no longer reads them, and they are
 * no sign of a newer peer: they have no schema and so no row, and are refused or skipped without an "update Talos" notice.
 */
export const ARCHIVED_FRAME_TYPES: ReadonlySet<string> = new Set([
  'voice_note',
  'voice.state',
  'voice.ask',
  'voice.progress',
  'voice.ended',
  'undo.request',
  'undo.request.result',
])

// ---- the per-feature groups ----------------------------------------------------------------------------------------
const family = <F extends FrameFamily>(f: F, signed: boolean) =>
  where((r) => r.family === f && (r.signed === 'owner') === signed)
export const SCHEDULE_OWNER_FRAME_TYPES = family('schedule', true) as readonly KeysWith<{
  family: 'schedule'
  signed: 'owner'
}>[]
export const HEARTBEAT_OWNER_FRAME_TYPES = family('heartbeat', true) as readonly KeysWith<{
  family: 'heartbeat'
  signed: 'owner'
}>[]
export const SESSION_OWNER_FRAME_TYPES = family('session', true)
export const SESSION_BRIDGE_FRAME_TYPES = family('session', false)
/** The session family's consumed and durable types as the protocol names them, `session.spawn` included on purpose (its row says
 *  so; `live: false`): no set the relay or the Mac reads takes it. */
export const SESSION_CONSUMABLE_FRAME_TYPES = where((r) => r.family === 'session' && r.consume !== 'none')
export const SESSION_DURABLE_FRAME_TYPES = where((r) => r.family === 'session' && r.durable)
export const V2_READ_OWNER_FRAME_TYPES = family('v2_read', true) as readonly KeysWith<{
  family: 'v2_read'
  signed: 'owner'
}>[]
export const V2_READ_RESPONSE_FRAME_TYPES = family('v2_read', false) as readonly KeysWith<{
  family: 'v2_read'
  signed: null | 'other'
}>[]
export const TERM_OWNER_FRAME_TYPES = family('term', true)
export const BROWSER_OWNER_FRAME_TYPES = family('browser', true)
export const BROWSER_FRAME_TYPES = where((r) => r.family === 'browser') as readonly KeysWith<{ family: 'browser' }>[]
export const TERM_FRAME_TYPES = where((r) => r.family === 'term') as readonly KeysWith<{ family: 'term' }>[]

// ---- the sets the relay, the bridge and the test relay route by ----------------------------------------------------
const set = (f: (r: FrameRow) => boolean): ReadonlySet<string> => new Set(where(f))
export const FRAME_SETS = {
  /** Owner frames: the Mac verifies the device and signature on the raw JSON before it trusts one. */
  owner: set((r) => r.signed === 'owner'),
  /** Frames the relay or the Mac keeps until the Mac records them: consumed on delivery, or once the result is recorded. */
  consumable: set((r) => r.consume !== 'none' && r.live),
  /** Relay -> Mac frames the relay stores and the Mac acks `delivered`, whether or not it also consumes them. */
  bridgeDurable: set((r) => r.durable && r.live && r.dirs.includes(R2B)),
  /** The same, without the consumable ones: acked `delivered` and then forgotten. */
  deliveredOnly: set((r) => r.durable && r.live && r.consume === 'none' && r.dirs.includes(R2B)),
  /** Mac -> relay frames the relay stamps, acks and remembers by id. */
  bridgeStored: set((r) => r.durable && r.live && r.dirs.includes(B2R)),
  /** Mac -> relay frames that go on to every pinned app. */
  bridgeToApps: set((r) => r.toApps),
  /** Owner frames the relay stores and passes to the Mac: a repeat of one (same id) is acked again, never passed on twice. */
  ownerStored: set((r) => r.signed === 'owner' && r.durable && r.live && r.dirs.includes(R2B)),
  /** Frames the relay checks the signing device of (an app may only send frames signed by its own session's device). */
  deviceChecked: set((r) => (r.signed === 'owner' || r.signed === 'owner_read') && r.live),
  /** Signed schedule and heartbeat requests: never stored, answered by request id. */
  scheduleOwner: set((r) => (r.family === 'schedule' || r.family === 'heartbeat') && r.signed === 'owner'),
  /** Signed reads (search, memory, files, folders, notes...): never stored, answered by request id. */
  v2Read: set((r) => r.family === 'v2_read' && r.signed === 'owner'),
  /** Signed reads the Mac answers on its read queue: never queued, never acked, a failed one is not remembered. */
  ephemeralRead: set(
    (r) =>
      (r.signed === 'owner' || r.signed === 'owner_read') &&
      (r.ephemeral === 'read' || r.ephemeral === 'term' || r.ephemeral === 'browser'),
  ),
  /** What an unpinned app socket may send, and be sent: enough to finish pairing and nothing of the owner's data. */
  pairingIn: set((r) => r.pairing === 'in' || r.pairing === 'both'),
  pairingOut: set((r) => r.pairing === 'out' || r.pairing === 'both'),
  /** App frames that show a person at the device, for the "last used" time. */
  showsPerson: set((r) => r.showsPerson),
  /** Frames whose module handler writes before the relay acks. */
  handlersFirst: set((r) => r.handlersFirst),
  /** Frames whose refusal the Mac must get to the relay (it replays the frame until it does). */
  mustHearNo: set((r) => r.mustHearNo),
  /** Frames both the relay and the Mac ignore for now (they fail closed). */
  notLive: set((r) => !r.live),
} as const
