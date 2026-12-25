// The Mac app reaches these resources over a filesystem socket. No TCP listener, browser cookie or relay credential.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, type Stats, unlinkSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { MAX_FRAME_BYTES, MessageFrame } from '@talos-app/protocol'
import { type BridgeContext, defaultThreadRef } from './context.ts'
import { DeviceStore } from './devices.ts'
import { writeFileAtomic } from './fsutil.ts'
import type { Inbound } from './inbound.ts'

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
      const { pathname } = new URL(request.url)
      const thread = defaultThreadRef(ctx).id
      if (request.method === 'GET' && pathname === '/') return new Response(page)
      if (request.method === 'GET' && pathname === '/history') {
        const { messages } = ctx.store.page({ thread_id: thread, limit: 60 })
        return Response.json({
          thread,
          messages: messages.map(({ id, author, text, choices }) => ({ id, author, text, choices })),
        })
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
