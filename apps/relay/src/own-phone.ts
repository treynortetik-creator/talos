// Only the loopback relay inside the Mac app. The person's click in PhoneServerPage authorizes one exact DNS name in the
// protected own-server folder. A check alone can never turn it on. No persistent Serve rule can outlive this launchd job.
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, Server } from 'node:http'
import type { Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { isTailnetName, MAX_FRAME_BYTES } from '@talos-app/protocol'
import type { Context, Hono } from 'hono'
import { getPath } from 'hono/utils/url'
import { WebSocketServer } from 'ws'
import { originalRequest } from './core/body-guard.ts'
import type { AppEnv, RelayServices } from './services.ts'

// Outside the ports available to Funnel. Cookies and passkeys share a hostname across ports, so don't share it with another app.
const port = 8444
const binaries = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
]
const env = { HOME: process.env.HOME, TAILSCALE_BE_CLI: '1', PATH: '/usr/bin:/bin' }
type Run = (...args: string[]) => Promise<string>
const command =
  (bin: string): Run =>
  (...args) =>
    new Promise((resolve, reject) => {
      execFile(bin, args, { env, timeout: 4000, maxBuffer: 4_000_000 }, (error, out) =>
        error ? reject(error) : resolve(out),
      )
    })

type Status = {
  state: 'missing' | 'login' | 'certificates' | 'changed' | 'ready' | 'busy' | 'on' | 'failed'
  name?: string
  retry?: boolean
}

export async function phoneStatus(run: Run | undefined, allowed: string, target?: string): Promise<Status> {
  if (!run) return { state: 'missing' }
  let status: {
    BackendState?: string
    CurrentTailnet?: { MagicDNSEnabled?: boolean }
    Self?: { DNSName?: string; CapMap?: object }
  }
  try {
    status = JSON.parse(await run('status', '--json'))
  } catch {
    return { state: 'failed', retry: true }
  }
  if (status?.BackendState !== 'Running') return { state: 'login' }
  if (status.CurrentTailnet?.MagicDNSEnabled === false) return { state: 'certificates' }
  const self = status.Self
  const name = typeof self?.DNSName === 'string' ? self.DNSName.toLowerCase().replace(/\.$/, '') : ''
  if (!self?.CapMap || !Object.hasOwn(self.CapMap, 'https') || !isTailnetName(name) || name.split('.').length !== 4)
    return { state: 'certificates' }
  if (allowed && allowed !== name) return { state: 'changed', name }
  try {
    const config = JSON.parse(await run('serve', 'status', '--json')) ?? {}
    if (typeof config !== 'object' || Array.isArray(config)) return { state: 'failed' }
    const foreground = config.Foreground ?? {}
    const empty = (o: object) => !Array.isArray(o) && typeof o === 'object' && Object.keys(o).length === 0
    if (!['Web', 'TCP', 'AllowFunnel'].every((k) => empty(config[k] ?? {}))) return { state: 'busy' }
    if (!target) return empty(foreground) ? { state: 'ready', name } : { state: 'busy' }
    const [key] = Object.keys(foreground)
    const rule = foreground[key]
    const handlers = rule?.Web?.[`${name}:${port}`]?.Handlers
    if (
      Object.keys(foreground).length === 1 &&
      rule?.TCP?.[port]?.HTTPS === true &&
      Object.keys(rule.TCP).length === 1 &&
      empty(rule.AllowFunnel ?? {}) &&
      Object.keys(rule.Web).length === 1 &&
      handlers?.['/']?.Proxy === target &&
      Object.keys(handlers).length === 1
    )
      return { state: 'on', name }
  } catch {
    return { state: 'failed', retry: true }
  }
  return { state: 'failed' }
}

// Only requests accepted by the separate listener have a phone origin. No request header can select it on the pinned listener.
const phones = new WeakMap<Request, string>()
export const phoneName = (c: Context<AppEnv>) => phones.get(originalRequest(c))

export function phoneListener(app: Hono<AppEnv>, name: string, live: () => boolean): Hono<AppEnv>['fetch'] {
  return (req, bindings) => {
    if (
      !live() ||
      req.headers.get('host') !== `${name}:${port}` ||
      req.headers.has('tailscale-funnel-request') ||
      getPath(req).startsWith('/bridge')
    )
      return new Response(null, { status: 403 })
    phones.set(req, name)
    return app.fetch(req, bindings)
  }
}

export const requestOrigin = (c: Context<AppEnv>) => {
  const name = phoneName(c)
  return name ? `https://${name}:${port}` : c.get('services').env.PUBLIC_ORIGIN
}
export const requestRP = (c: Context<AppEnv>) => phoneName(c) ?? c.get('services').env.RP_ID

// Hono's one upgrade listener handles only WebSockets. Leave everything else with the HTTP request handler.
export const shouldUpgradeCallback = (req: IncomingMessage) => req.headers.upgrade?.toLowerCase() === 'websocket'

export function socketServer() {
  return new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES, // counted after unpacking too
    // each frame is packed on its own, so its length says nothing about an earlier one's text
    perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true },
  })
}

export function servePhone(app: Hono<AppEnv>, name: string, live: () => boolean, requestTimeout: number) {
  const wss = socketServer()
  const http = serve({
    hostname: '127.0.0.1',
    port: 0,
    websocket: { server: wss },
    serverOptions: { requestTimeout, shouldUpgradeCallback },
    fetch: phoneListener(app, name, live),
  }) as Server
  return { http, wss }
}

export function watchPhone(
  services: RelayServices,
  app: Hono<AppEnv>,
  requestTimeout: number,
  push: (subject?: string) => void,
) {
  const dir = dirname(services.env.DATA_DIR)
  const read = (file: string) => {
    try {
      const path = join(dir, file)
      return existsSync(path) ? readFileSync(path, 'utf8').trim() : ''
    } catch {
      return ''
    }
  }
  let active: { name: string; target: string; close: () => void; retrying?: boolean } | undefined
  let stopped = false
  const allowed = () => (stopped || existsSync(join(dir, 'left')) ? '' : read('phone-allowed'))
  const close = () => {
    push()
    active?.close()
    active = undefined
  }

  async function start(name: string, bin: string, run: Run): Promise<Status> {
    // The server itself owns this ephemeral port. Never forward to a saved port or ask Serve to ignore a bad certificate.
    const sockets = new Set<Socket>()
    let live = false
    const { http, wss } = servePhone(app, name, () => live, requestTimeout)
    http.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => sockets.delete(socket))
    })
    let child: ReturnType<typeof spawn> | undefined
    const stop = () => {
      live = false
      // Keep the port occupied until Serve has let go, even if its exit takes a moment.
      if (child?.exitCode === null && child.signalCode === null && child.pid) {
        child.once('exit', () => http.close())
        child.kill()
      } else http.close()
      for (const socket of sockets) socket.destroy()
      wss.close()
    }
    try {
      await new Promise<void>((ok, fail) => {
        http.once('listening', ok)
        http.once('error', fail)
      })
      const bound = http.address()
      if (!bound || typeof bound === 'string' || allowed() !== name) return { state: 'failed' }
      const target = `http://127.0.0.1:${bound.port}`
      child = spawn(bin, ['serve', `--https=${port}`, target], { env, stdio: 'ignore' })
      let ended = false
      const end = () => {
        ended = true
        if (active?.close === stop) close()
      }
      child.once('error', end)
      child.once('exit', end)
      for (const ms of [250, 500, 1000]) {
        await pause(ms)
        if (ended || allowed() !== name) break
        const checked = await phoneStatus(run, name, target)
        if (checked.state === 'on' && !ended && allowed() === name) {
          active = { name, target, close: stop }
          push(`https://${name}:${port}`)
          live = true
          return checked
        }
      }
      return { state: 'failed' }
    } finally {
      if (!live) stop()
    }
  }

  let seen = read('phone-check')
  let previous = ''
  let next = 0
  let checking = false
  const tick = async () => {
    const name = allowed()
    if (active && active.name !== name) close()
    const id = read('phone-check')
    if (checking || (id === seen && previous === name && (!name || Date.now() < next))) return
    checking = true
    try {
      if (previous && previous !== name) services.db.prepare('delete from core_push_subs').run()
      previous = name
      seen = id
      const bin = binaries.find((b) => existsSync(b))
      const run = bin ? command(bin) : undefined
      let status = await phoneStatus(run, name, active?.target)
      if (active) {
        active.retrying = !!status.retry && !active.retrying
        if (active.retrying) status = { state: 'on', name }
      }
      if (status.state !== 'on') close()
      if (bin && run && name && name === allowed() && status.state === 'ready') status = await start(name, bin, run)
      if (stopped || name !== allowed()) return
      if (status.state === 'on' && active?.name !== name) status = { state: 'failed' }
      const file = join(dir, 'phone-state')
      const reply = { state: status.state, name: status.name, id, port: services.env.PORT }
      writeFileSync(`${file}.new`, JSON.stringify(reply), { mode: 0o600 })
      renameSync(`${file}.new`, file)
    } catch {
      close()
    } finally {
      next = Date.now() + (active?.retrying ? 3000 : 60_000)
      checking = false
    }
  }
  const timer = setInterval(() => void tick(), 1000)
  void tick()
  return () => {
    stopped = true
    clearInterval(timer)
    close()
  }
}
