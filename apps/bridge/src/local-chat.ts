// The Mac app reaches these resources over a filesystem socket. No TCP listener, browser cookie or relay credential.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, type Stats, unlinkSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import {
  CardResolveFrame,
  MAX_FRAME_BYTES,
  MessageFrame,
  type MessageT,
  SessionControlFrame,
} from '@talos-app/protocol'
import type { LedgerRow } from './cards-ledger.ts'
import { type BridgeContext, defaultThreadRef, threadRef } from './context.ts'
import { DeviceStore } from './devices.ts'
import { writeFileAtomic } from './fsutil.ts'
import type { Inbound } from './inbound.ts'
import { sdkMainState } from './main-wake.ts'
import { windowFinds, windowTitle } from './permission/window-finds.ts'

// Only a plain owner message is meaningful here. In particular, the local app cannot supply unsigned relay metadata.
const LocalMessage = MessageFrame.pick({
  v: true,
  type: true,
  id: true,
  ts: true,
  device_id: true,
  osig: true,
  thread_id: true,
  client_msg_id: true,
  text: true,
  attachments: true,
})

// A yes or a no to one card, and nothing else: no edit, no "always", no note, and no unsigned field such as the relay's time stamp.
const LocalCard = CardResolveFrame.pick({
  v: true,
  type: true,
  id: true,
  ts: true,
  device_id: true,
  osig: true,
  card_id: true,
  action: true,
  payload_hash: true,
}).strict()

/**
 * The cards the Mac app may ask about in its own small window: a scheduled job, made by the bridge, and a permission question a session of
 * this run waits on now. Nothing the agent can make itself.
 */
export const isLocalCard = (ctx: BridgeContext, row: LedgerRow) =>
  row.binding.kind === 'permission'
    ? ctx.permission.askedHere(row.id)
    : row.actor === 'bridge' && row.binding.kind === 'schedule'

/** How long a message counts as being worked on before the agent's turn shows. */
const PICK_UP_MS = 30_000

/** What the line under the chat says: the agent works (`turn`: what a Stop names), or waits for a press in the small window. */
function doing(ctx: BridgeContext, last: MessageT | undefined) {
  const now = ctx.clock.now()
  const main = ctx.env.mainSdk ? sdkMainState(ctx.paths.home, now) : undefined
  if (!main) return null // not running, or not known: nothing is claimed
  const turn = main.state.busy && !main.moved ? { turn: main.state.turn_id } : undefined
  if (ctx.ledger.list('pending').some((r) => ctx.permission.askedHere(r.id))) return { ...turn, asks: true }
  if (turn) return turn
  return last?.author === 'owner' && now - Date.parse(last.created_at) < PICK_UP_MS ? {} : null
}

// A killed bridge can leave its socket on disk. A successful connection or an uncertain probe leaves the path alone.
async function clearDeadSocket(path: string, original: Stats) {
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path)
    const occupied = () => {
      probe.destroy()
      reject(new Error('chat socket path is in use'))
    }
    probe.once('connect', occupied)
    probe.setTimeout(1000, occupied)
    probe.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ECONNREFUSED' || e.code === 'ENOENT') resolve()
      else reject(e)
    })
  })
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (!current) return
  if (!current.isSocket() || current.ino !== original.ino || current.dev !== original.dev)
    throw new Error('chat socket changed during startup')
  unlinkSync(path)
}

export async function startLocalChat(ctx: BridgeContext, inbound: Inbound) {
  const dir = ctx.paths.hubDir
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error('chat needs a private run directory')
  chmodSync(dir, 0o700)
  const socket = join(dir, 'chat.sock')
  if (Buffer.byteLength(socket) >= (process.platform === 'darwin' ? 104 : 108))
    throw new Error('chat socket path is too long')
  const existing = lstatSync(socket, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isSocket() || existing.uid !== stat.uid) throw new Error('chat socket path is occupied')
    await clearDeadSocket(socket, existing)
    if (ctx.closing) return
  }
  const devices = new DeviceStore(join(dir, 'chat-device.json'))
  const page = Bun.file(new URL('../../web/local-chat.html', import.meta.url))
  const token = randomBytes(32).toString('hex')
  const expected = Buffer.from(`Bearer ${token}`)
  const server = Bun.serve({
    unix: socket,
    maxRequestBodySize: MAX_FRAME_BYTES,
    development: false,
    async fetch(request) {
      const supplied = Buffer.from(request.headers.get('authorization') ?? '')
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        return new Response(null, { status: 403 })
      if (ctx.closing) return new Response(null, { status: 503 })
      const { pathname, searchParams } = new URL(request.url)
      const thread = defaultThreadRef(ctx).id
      if (request.method === 'GET' && pathname === '/') return new Response(page)
      if (request.method === 'GET' && pathname === '/history') {
        const { messages } = ctx.store.page({ thread_id: thread, limit: 60 })
        return Response.json({
          thread,
          agent: ctx.config.config.agent.name,
          doing: doing(ctx, messages.at(-1)),
          messages: messages.map(({ id, author, kind, text, choices }) => ({ id, author, kind, text, choices })),
        })
      }
      if (request.method === 'GET' && pathname === '/card') {
        const now = ctx.clock.now()
        // `asks=1`: this app shows permission questions too. One waits with the agent standing still, so it goes first.
        const asks = searchParams.get('asks') === '1'
        if (asks) ctx.permission.windowLooked()
        const rows = ctx.ledger.list('pending').filter((r) => isLocalCard(ctx, r) && Date.parse(r.expires_at) > now)
        const row =
          (asks && rows.find((r) => r.binding.kind === 'permission')) || rows.find((r) => r.binding.kind === 'schedule')
        const card = row && ctx.permission.cardOf(row.id)
        const other = card && card.thread_id !== thread ? threadRef(ctx, card.thread_id).name : undefined
        // the binding itself: the app works out the hash it signs from what it shows. `seen` stands beside it and is not signed
        return Response.json({
          card: row?.binding ?? null,
          ...(card ? { seen: { title: windowTitle(card), finds: windowFinds(card, other) } } : {}),
        })
      }
      if (request.method === 'POST' && pathname === '/card') {
        const raw = await request.json().catch(() => null)
        const parsed = LocalCard.safeParse(raw)
        if (!parsed.success || parsed.data.action === 'revise') return new Response(null, { status: 400 })
        return new Response(null, { status: await inbound.localCard(raw, parsed.data, devices) })
      }
      if (request.method === 'POST' && pathname === '/stop') {
        const raw = await request.json().catch(() => null)
        const parsed = SessionControlFrame.safeParse(raw)
        // a Stop of this chat's agent and nothing else, with no unsigned field from a relay
        if (!parsed.success || parsed.data.action !== 'stop' || parsed.data.thread_id !== thread || 'relay' in raw)
          return new Response(null, { status: 400 })
        return new Response(null, { status: await inbound.localStop(raw, parsed.data, devices) })
      }
      if (request.method !== 'POST' || pathname !== '/message') return new Response(null, { status: 404 })
      const raw = await request.json().catch(() => null)
      const parsed = LocalMessage.safeParse(raw)
      if (!parsed.success) return new Response(null, { status: 400 })
      const frame = parsed.data
      if (frame.thread_id !== thread || frame.attachments.length || !frame.text.trim())
        return new Response(null, { status: 400 })
      const status = await inbound.localMessage(raw, frame, devices)
      return new Response(null, { status })
    },
  })
  try {
    chmodSync(socket, 0o600)
    writeFileAtomic(join(dir, 'chat-token'), token, 0o600)
  } catch (error) {
    void server.stop(true)
    throw error
  }
  return { close: () => void server.stop(true) }
}
