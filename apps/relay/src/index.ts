// Relay entry point: env -> services -> migrations (inside openDatabase) -> modules -> HTTP + WebSocket server.
// Importing this file has no side effects; `main()` runs only when the file is the process entry point.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { pathToFileURL } from 'node:url'
import { serve } from '@hono/node-server'
import { MAX_FRAME_BYTES, WS_CLOSE } from '@talos-app/protocol'
import type { LoopWatchSeams } from '@talos-app/protocol/event-loop-stall'
import { WebSocketServer } from 'ws'
import { rollbackFailedStart } from './core/db.ts'
import { closeLinks } from './core/http-link.ts'
import { installConsoleScrub, logHashKeyFor, scrubError } from './core/log.ts'
import { fileFatalProblem, installFatalHandlers, watchRelayLoop } from './core/problems.ts'
import { createWebPushTransport } from './core/push.ts'
import { type CreateOptions, createRelayServices, findRuntime, runtimeOf } from './core/runtime.ts'
import { loadEnv, type RelayEnv } from './env.ts'
import { registerModules } from './modules.ts'
import { ownDataLost, watchOwnData } from './own-data.ts'
import { watchPhone } from './own-phone.ts'
import { fillEnv, SetupRefused } from './own-setup.ts'
import { buildApp } from './routes.ts'
import type { PushTransport, RelayServices } from './services.ts'

export { loadEnv } from './env.ts'
export { migrate } from './migrate.ts'

export type RunningRelay = {
  services: RelayServices
  /** Port actually bound (PORT=0 picks a free one). */
  port: number
  /** The node server, for tests that look at its limits. */
  http: import('node:http').Server
  /** Open WebSockets right now (apps and the bridge), for the stop log line. */
  socketCount(): number
  stop(): Promise<void>
}

/** Above the upload guard's 10 minute ceiling, so the guard (408) always speaks first. */
export const REQUEST_TIMEOUT_MS = 11 * 60_000

/** Boots a relay. `registerModules` runs the core, auth and hooks registrations. */
export async function startRelay(
  opts: Partial<Omit<CreateOptions, 'env'>> & {
    env: RelayEnv
    host?: string
    /** Overrides env.PORT; 0 picks a free port (the env schema's minimum is 1, so tests use this). */
    port?: number
    /** Tests: the event-loop watch's readings and timer. */
    loopWatch?: LoopWatchSeams
  },
): Promise<RunningRelay> {
  const { TLS_CERT_FILE: cert, TLS_KEY_FILE: key } = opts.env
  const tls = cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined
  const own =
    tls &&
    opts.host === '127.0.0.1' &&
    process.platform === 'darwin' &&
    opts.env.PUBLIC_ORIGIN === `https://127.0.0.1:${opts.env.PORT}`
  // A push service needs the phone's HTTPS address as the subject. No browser alerts while access is off.
  let phonePush: PushTransport | undefined
  const transport: PushTransport = {
    name: 'webpush',
    async send(...args) {
      return phonePush?.send(...args) ?? { ok: false, gone: false }
    },
  }
  const services = createRelayServices(own && !opts.transport ? { ...opts, transport } : opts)
  try {
    await registerModules(services)
  } catch (e) {
    findRuntime(services)?.stop() // timers a module armed before it threw
    // the start-up check failed: a database this boot migrated goes back to its snapshot (the new version never ran)
    rollbackFailedStart(services.db, 'start-up check failed')
    throw e
  }
  // Sweeps (they delete files), timers and the hub begin only now that no registration can throw any more: a failed start
  // above leaves the data exactly as the restored snapshot has it.
  findRuntime(services)?.start()
  const app = buildApp(services)
  // The last run's fatal error, if it left one, goes to the Mac now. A failure here must not stop the relay booting.
  await fileFatalProblem(services).catch((e) =>
    services.log.warn({ err: (e as Error).name }, 'fatal problem not filed'),
  )
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES, // counted after unpacking too
    // A client that offers compression gets it; one that does not works as before. Only frames sent with `compress` are packed
    // (Hub.sendApp, from 1 KB up), each on its own: nothing from one frame is used for the next.
    perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true },
  })
  const server = serve({
    fetch: app.fetch,
    port: opts.port ?? services.env.PORT,
    hostname: opts.host ?? '0.0.0.0',
    createServer: tls ? createSecureServer : createServer,
    // Node's default `requestTimeout` (300 s) counts the WHOLE request however steadily bytes flow, and answers 400 on
    // expiry, which cut a slow 50 MB upload short of the body guard's 10 min ceiling (core/body-guard.ts). Kept as a
    // backstop for every other route, just above that ceiling.
    serverOptions: { requestTimeout: REQUEST_TIMEOUT_MS, ...tls },
    websocket: { server: wss },
  })
  // Every socket needs an 'error' listener for as long as it lives. Node drops the HTTP server's own on 'upgrade', and
  // @hono/node-server answers a refused upgrade (403/401/429) by writing to the raw socket: a client reset right after
  // that was an uncaught ECONNRESET that killed the whole process (bughunt D). Tracked so shutdown can destroy them too.
  const http = server as unknown as import('node:http').Server
  const sockets = new Set<import('node:net').Socket>()
  let stopping = false
  const track = (s: import('node:net').Socket) => {
    if (stopping) return void s.destroy()
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
    s.on('error', () => s.destroy())
  }
  http.on('connection', track)
  if (tls) http.on('secureConnection', track) // an upgraded socket is this one, not the bare one under it
  // Having a 'clientError' listener replaces node's default answer, so give the same one.
  http.on('clientError', (_err, s) => {
    if (s.writable) s.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    s.destroy()
  })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : services.env.PORT
  services.log.info({ port }, 'relay listening')
  const stopPhone =
    own && port === services.env.PORT
      ? watchPhone(services, app, REQUEST_TIMEOUT_MS, (subject) => {
          const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = services.env
          phonePush =
            subject && publicKey && privateKey ? createWebPushTransport({ publicKey, privateKey, subject }) : undefined
        })
      : undefined
  const stopLoopWatch = watchRelayLoop(services, opts.loopWatch)
  return {
    services,
    port,
    http,
    /** Open WebSockets right now (apps and the bridge), for the stop log line. */
    socketCount: () => wss.clients.size,
    async stop() {
      // no new connection while this one drains: a client coming straight back must reach the next relay, not this one (a
      // dropped dial is retried within the client's restart window)
      stopping = true
      stopPhone?.()
      stopLoopWatch()
      runtimeOf(services).stop()
      // Say "restarting" (1012) so clients come straight back, give them up to 500 ms to finish closing, then terminate what
      // is left: a client that never finished its handshake, or a phone that went half-open, would otherwise keep close()
      // waiting until the platform's SIGKILL. Every socket is destroyed after, with a deadline as the backstop.
      for (const c of wss.clients) {
        try {
          c.close(WS_CLOSE.RESTARTING, 'restarting')
        } catch {
          c.terminate()
        }
      }
      // the same word for the apps that are here over HTTPS, and a moment for that answer to leave
      if (closeLinks(services)) await new Promise<void>((r) => setTimeout(r, 50))
      const drainBy = Date.now() + 500
      while (wss.clients.size > 0 && Date.now() < drainBy) await new Promise<void>((r) => setTimeout(r, 20))
      for (const c of wss.clients) c.terminate()
      wss.close()
      await Promise.race([
        new Promise<void>((resolve) => {
          http.close(() => resolve())
          http.closeAllConnections?.()
          for (const s of sockets) s.destroy()
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 5000).unref()),
      ])
      try {
        services.db.pragma('wal_checkpoint(TRUNCATE)')
        services.db.close()
      } catch {
        // already closed
      }
    },
  }
}

/** RELAY_BIND_HOST unset: every address (the container). Set, even empty: that host, and empty means loopback, never every address. */
export function bindHostFromEnv(v: string | undefined): string | undefined {
  return v === undefined ? undefined : v.trim() || '127.0.0.1'
}

async function main(): Promise<void> {
  const own = fillEnv(process.env)
  const env: RelayEnv = { ...loadEnv(own.env), ...(own.ownFile ? { OWN_FILE: own.ownFile } : {}) }
  if (own.note) process.stdout.write(`${own.note}\n`)
  installConsoleScrub(console, logHashKeyFor(env.DATA_KEY, env.RELAY_LOG_HASH_KEY)) // whatever a dependency prints is scrubbed too, hashed with the logger's key
  const webDir = process.env.TALOS_WEB_DIR
  installFatalHandlers({ dataDir: env.DATA_DIR })
  // only the server inside the Mac app has a certificate of its own
  if (env.TLS_CERT_FILE && ownDataLost(env.DATA_DIR)) {
    console.error('the database was lost: this server waits until the Mac app has put the rest aside')
    process.exit(1)
  }
  // RELAY_BIND_HOST (the machine's own relay sets 127.0.0.1; unset keeps listening on every address, as the container does)
  const host = bindHostFromEnv(process.env.RELAY_BIND_HOST)
  const relay = await startRelay({ env, ...(webDir ? { webDir } : {}), ...(host ? { host } : {}) })
  if (env.TLS_CERT_FILE)
    watchOwnData(env.DATA_DIR, () => {
      console.error('the database is damaged: this server ends, and the Mac app starts it with a new one')
      process.exit(1)
    })
  // One line when the platform stops this container and one when it is down: with "relay listening" from the next one, the
  // logs give each deploy's real outage (Pantheon 2026-11-15, the "disconnected" flashes). No ids, no addresses.
  let stopping = false
  const shutdown = (signal: string) => {
    if (stopping) return
    stopping = true
    const t0 = Date.now()
    relay.services.log.info({ signal, sockets: relay.socketCount() }, 'relay stopping')
    setTimeout(() => process.exit(1), 10_000).unref() // never wait for the platform's SIGKILL
    void relay.stop().then(() => {
      relay.services.log.info({ ms: Date.now() - t0 }, 'relay stopped')
      process.exit(0)
    })
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    if (e instanceof SetupRefused) process.stderr.write(`${e.message}\n`)
    else console.error(scrubError(e))
    process.exit(1)
  })
}
