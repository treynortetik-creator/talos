// `talos-app own-server on|off|status|code|new-code|railway`: the Talos server inside the Mac app, for a person without an invite. The Mac connects locally
// (127.0.0.1, https with a certificate made here) and runs as a LaunchAgent of its own, so it goes on while the window is closed and
// after a restart of the Mac. The Mac app runs `on` at each launch: nothing changes while all is as it should be, and after an update
// the new server takes over. `off` gives the Mac its chat window back, with everything in it. TALOS_APP_OWN_SERVER=0 (bridge.env) switches it off.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CliIO } from './cli-main.ts'
import { type BridgeEnv, parseEnvFile, paths } from './config.ts'
import { type BridgeContext, postSystemNotice } from './context.ts'
import { type DeviceEntry, DeviceStore } from './devices.ts'
import { AGAIN, PRESS } from './enroll-files.ts'
import { ensureDir, writeFileAtomic, writeJsonAtomic } from './fsutil.ts'
import { askBridgeRestart } from './join-restart.ts'
import { MOVED_AWAY_LINE, movedAway } from './moved-away.ts'
import { HELLO_KV } from './onboarding-hello.ts'
import {
  certificateIn,
  isOwnAddress,
  KEPT_DAYS,
  onOwnServer,
  ownServerLeft,
  ownServerPaths,
  ownServerPin,
  ownServerSwitchedOff,
  ownServerUrl,
} from './own-server-files.ts'
import { cmdOwnServerRailway, type RailwayDeps } from './own-server-railway.ts'
import { putAside, whatIsBroken } from './own-server-repair.ts'
import { mintJoinCode } from './relay/invite-cli.ts'
import { defaultIsLive, defaultKeys, type RelayLocalDeps, readOr, START_WAIT_MS } from './relay-local-core.ts'
import { abs, launchdBackend, str } from './relay-local-launchd.ts'
import { validAppPath } from './status-file.ts'
import { appBun } from './supervisor/launchd.ts'
import { homeFor } from './test-run.ts'

export const OWN_SERVER_LABEL = 'com.talos.own-server'
export const OWN_SERVER_PLIST = `${OWN_SERVER_LABEL}.plist`
/** The first port tried, and how many after it. */
const PORTS = [47_800, 50] as const
/** Our own server, only just started, may take this long to answer; and as long to let go of its port. */
const PORT_WAIT_MS = 15_000
/** A server that answers late is well: on a busy Mac it may take this long. One that ended refuses at once. */
const ANSWER_MS = 20_000
const LOG_MAX_BYTES = 5 * 1024 * 1024
const LOG_NAME = 'own-server.log'
/** As long as the server takes the code (OWN_INVITE_TTL_MS in the relay). */
const CODE_MS = 30 * 24 * 3600_000
/** Any of these, even empty, means an agent's shell. */
const AGENT_VARS = ['CLAUDECODE', 'TALOS_APP_WORKER_NONCE', 'TALOS_APP_WORKER_THREAD', 'TALOS_SESSION_ROLE']

export type OwnServerDeps = Partial<
  Pick<RelayLocalDeps, 'launchctl' | 'unitDir' | 'logDir' | 'userHome' | 'realHome' | 'uid' | 'isLive' | 'platform'>
> & {
  /** The server's folder (Contents/Resources/server) and the bun that runs it; the Mac app's own by default. */
  server?: string
  bun?: string
  /** The public half of the bridge's key, which the server lets in; made when there is none yet. */
  publicKey: () => Promise<string>
  /** Writes the address into bridge.env, as `talos-app init --relay-url` does. */
  init: (url: string) => Promise<void>
  /** `railway`: a stand-in for Railway's tool and the network. */
  railway?: RailwayDeps
}

/** Makes `path` (0600) unless it is there: whole or not at all, and of two at once the first wins. */
function makeOnce(path: string, body: () => string): void {
  if (existsSync(path)) return
  const mine = `${path}.${process.pid}`
  try {
    writeFileSync(mine, body(), { mode: 0o600, flush: true })
    linkSync(mine, path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  } finally {
    rmSync(mine, { force: true })
  }
}

/** A key and a certificate for 127.0.0.1 that this Mac signs itself. macOS's own openssl; nothing goes over the network. */
function newCertificate(dir: string): string {
  const key = join(dir, `new-key.${process.pid}`)
  const args =
    'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -nodes -days 7300 -sha256'
  try {
    writeFileSync(key, '', { mode: 0o600 }) // openssl keeps the mode of a file that is there
    const r = spawnSync(
      '/usr/bin/openssl',
      [...args.split(' '), '-subj', '/CN=Talos on this Mac', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key],
      { encoding: 'utf8', timeout: 20_000, env: {} },
    )
    const cert = r.status === 0 ? certificateIn(r.stdout) : undefined
    if (!cert) throw new Error('the certificate of the Talos server on this Mac could not be made')
    return `${cert}\n${readFileSync(key, 'utf8')}`
  } finally {
    rmSync(key, { force: true })
  }
}

type Unit = { bun: string; server: string; build: string; home: string; url: string; publicKey: string; logs: string }

export function ownServerPlist(u: Unit): string {
  const p = ownServerPaths(u.home)
  const env: Record<string, string> = {
    NODE_ENV: 'production',
    PORT: new URL(u.url).port,
    RELAY_BIND_HOST: '127.0.0.1',
    TRUST_PROXY_HOPS: '0',
    DATA_DIR: p.data,
    TALOS_WEB_DIR: join(u.server, 'web'),
    PUBLIC_ORIGIN: u.url,
    RP_ID: '127.0.0.1',
    VAPID_SUBJECT: u.url,
    TLS_CERT_FILE: p.tls,
    TLS_KEY_FILE: p.tls,
    BRIDGE_PUBKEY: u.publicKey,
    // a link from here would name an address that only this Mac has
    SHARE_ENABLED: '0',
    LOG_LEVEL: 'warn',
    // read by nobody: a new version makes this text another one, and that starts the server again
    TALOS_SERVER_BUILD: u.build,
  }
  const logs = abs('logs', u.logs)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${OWN_SERVER_LABEL}</string>
  <key>AssociatedBundleIdentifiers</key>
  <string>app.talos.desktop</string>
  <!-- The keys are in server.env (mode 600), never in this file. -->
  <key>ProgramArguments</key>
  <array>
    <string>${abs('bun', u.bun)}</string>
${str('env file', `--env-file=${p.env}`)}
    <string>${abs('server', join(u.server, 'dist/index.js'))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${abs('server', u.server)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${k}</key>\n${str(k, v)}`)
  .join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${logs}/own-server.log</string>
  <key>StandardErrorPath</key>
  <string>${logs}/own-server.log</string>
</dict>
</plist>
`
}

/** Whether `home`'s own server itself (the pin) answers, and with `build` when one is named. */
async function answers(home: string, build?: string): Promise<boolean> {
  const url = ownServerUrl(home)
  const ca = url && ownServerPin(url, home)
  if (!ca) return false
  try {
    const init = { signal: AbortSignal.timeout(ANSWER_MS), tls: { ca: [ca] } } as RequestInit
    const body = (await (await fetch(`${url}/healthz`, init)).json()) as { ok?: unknown; version?: unknown }
    return body.ok === true && (build === undefined || body.version === build)
  } catch {
    return false
  }
}

function backendOf(env: BridgeEnv, d: Omit<OwnServerDeps, 'init' | 'publicKey'>, health: () => Promise<boolean>) {
  const userHome = d.userHome ?? env.userHome ?? homedir()
  const logDir = d.logDir ?? join(homeFor('logs', userHome), 'Library/Logs/Talos')
  const unitDir = d.unitDir ?? join(homeFor('login items', userHome), 'Library/LaunchAgents')
  const isLive = d.isLive ?? defaultIsLive
  const none = { tailscale: async () => ({ code: null, stdout: '', stderr: '' }), node: '', relayDir: '', webDir: '' }
  const backend = launchdBackend({ ...none, ...d, userHome, logDir, unitDir, isLive, health }, OWN_SERVER_LABEL)
  return { backend, logDir, isLive, userHome }
}

/** Keeps the server's log within its limit. Emptied in place: launchd holds the file open while the server runs. */
export function trimOwnServerLog(logDir: string): void {
  const log = join(logDir, LOG_NAME)
  if (!existsSync(log) || statSync(log).size <= LOG_MAX_BYTES) return
  copyFileSync(log, `${log}.old`)
  truncateSync(log)
}

/** The start file is this home's (the label is one per person, a Talos home is not). */
const isOurs = (plist: string, home: string) => plist.includes(`<string>${ownServerPaths(home).data}</string>`)

/** Stops it and takes it out of the login items; its data and keys stay. A sentence when it would not stop. */
export async function ownServerOff(
  env: BridgeEnv,
  d: Omit<OwnServerDeps, 'init' | 'publicKey'> = {},
): Promise<string | undefined> {
  // A move, removal or explicit off also withdraws the permission. Undo never publishes a server.
  let failure: string | undefined
  try {
    rmSync(ownServerPaths(env.home).phone, { force: true })
  } catch {
    failure = 'Talos could not clear phone access on this Mac.'
  }
  const { backend } = backendOf(env, d, async () => false)
  if (!isOurs(readOr(backend.path), env.home)) return failure
  return (await backend.stop?.('', ''))?.fail ?? failure
}

/**
 * This Mac works with another server or address from now on, which knows only `keep`. A window that was connected before connects again
 * there, but not by itself: the mark stays, and says that it takes the person's click (own-window.ts).
 */
function windowAnew(home: string, devices: DeviceStore, keep: DeviceEntry[]): void {
  const mark = paths(home).ownWindowUsed
  const before = devices.list().length > 0 || existsSync(mark)
  if (before && !keep.length && !devices.isCorrupt()) writeFileAtomic(mark, `${PRESS}\n`, 0o600, { durable: true })
  devices.replaceAll(keep)
}

/**
 * The server begins with new data at the address it had. The one window this Mac trusts keeps its place here, and the server is told of it
 * again (`AGAIN`). More than one, none that is whole, or one the person signed out: as after a move to another server.
 */
function windowAgain(home: string, devices: DeviceStore, now: number): void {
  const [one, ...more] = devices.list()
  if (one) writeFileAtomic(ownServerPaths(home).renewed, `${new Date(now).toISOString()}\n`, 0o600)
  const out = existsSync(ownServerPaths(home).signedOut)
  const same = !out && !more.length && one?.pubkey_jwk && one.pinned_at && !one.revoked_at
  if (same) writeFileAtomic(paths(home).ownWindowUsed, `${AGAIN}${one.id}\n`, 0o600, { durable: true })
  else windowAnew(home, devices, [])
}

const savedDevices = (home: string): DeviceEntry[] => {
  try {
    return JSON.parse(readFileSync(ownServerPaths(home).devices, 'utf8')) as DeviceEntry[]
  } catch {
    return []
  }
}

/** Takes the own server's address out of bridge.env: a bridge without one serves the chat window. */
function forgetAddress(home: string): void {
  const file = paths(home).envFile
  const lines = readOr(file).split('\n')
  const kept = lines.filter((l) => !/^\s*(export\s+)?TALOS_APP_RELAY_URL\s*=/.test(l))
  if (kept.length < lines.length) writeFileAtomic(file, kept.join('\n'), 0o600)
  askBridgeRestart(home)
}

/**
 * After a join or its undo. To another server: the own one stops, and what it holds is a copy from now on. Back to the own one: it
 * runs again. `was`: this Mac worked with its own server before; `had`: the devices it trusted then, which the other server does not know.
 */
export async function ownServerAfterJoin(
  env: BridgeEnv,
  io: CliIO,
  d: OwnServerDeps,
  raw: Record<string, string | undefined>,
  was: boolean,
  had: DeviceEntry[] = [],
): Promise<void> {
  const relayUrl = parseEnvFile(readOr(paths(env.home).envFile)).TALOS_APP_RELAY_URL?.replace(/\/+$/, '')
  const is = onOwnServer({ home: env.home, relayUrl })
  if (was === is || !ownServerUrl(env.home)) return
  if (is) {
    // none are left after KEPT_DAYS: the window connects anew
    windowAnew(env.home, new DeviceStore(paths(env.home).devicesJson), savedDevices(env.home))
    return void (await cmdOwnServer({ ...env, relayUrl }, ['on'], { ...io, out: () => {} }, d, raw))
  }
  writeFileSync(ownServerPaths(env.home).left, `${new Date(io.now()).toISOString()}\n`, { mode: 0o600 })
  writeJsonAtomic(ownServerPaths(env.home).devices, had, 0o600)
  const devices = new DeviceStore(paths(env.home).devicesJson)
  windowAnew(
    env.home,
    devices,
    devices.list().filter((d) => !had.some((h) => h.id === d.id)),
  )
  const fail = await ownServerOff(env, d)
  if (fail) io.err(`The Talos server on this Mac could not be stopped.\n${fail}`)
}

/** Takes the copy of a server that was left away when its time is over. The port stays: `join --undo` may still name that address. */
export async function dropOldOwnServer(env: BridgeEnv, now: number, off = ownServerOff): Promise<void> {
  const left = ownServerLeft(env.home)
  if (left === undefined || onOwnServer(env) || now - left < KEPT_DAYS * 24 * 3600_000) return
  if (await off(env)) return // it still runs: nothing is taken from under it
  const p = ownServerPaths(env.home)
  for (const n of readdirSync(p.dir)) if (n !== 'port' && n !== 'left') rmSync(join(p.dir, n), { recursive: true })
  rmSync(p.left) // last: a removal that was cut short goes on at the next look
}

export const WHOLE_APP_LINE = 'Talos is now the whole app on this Mac. Your messages and schedules are in it.'
export const movedLine = (host: string) =>
  `This Mac now works with ${host}. Your threads, messages, schedules and notes came along. The old copy on this Mac is removed after ${KEPT_DAYS} days.`
const SAID_KV = 'own_server_said'

/** At the first connection of a run: says once that the chat window became the whole app, or that everything went along to a server. */
export async function sayOwnServerNews(ctx: BridgeContext): Promise<void> {
  const { home, relayUrl } = ctx.env
  const said = ctx.store.kvGet(SAID_KV)
  if (onOwnServer(ctx.env)) {
    ctx.store.kvSet(SAID_KV, 'here')
    // a new Mac has not been greeted yet at this point: for that person it never was anything else
    if (said === undefined && ctx.store.kvGet(HELLO_KV) !== undefined) await postSystemNotice(ctx, WHOLE_APP_LINE)
  } else if (said === 'here' && relayUrl && ownServerLeft(home) !== undefined) {
    ctx.store.kvSet(SAID_KV, 'left')
    await postSystemNotice(ctx, movedLine(new URL(relayUrl).host))
  }
}

/**
 * Waits for `up` while the server has a process. `dead`: it had none for three seconds, so it ends right after each start and launchd
 * holds it back; waiting on would only keep the person from the chat window.
 */
async function serverComes(
  up: () => Promise<boolean>,
  limitMs: number,
  backend: ReturnType<typeof launchdBackend>,
  io: CliIO,
): Promise<'up' | 'dead' | 'late'> {
  const until = io.now() + limitMs
  for (let without = 0; !(await up()); await io.sleep(500)) {
    without = (await backend.status()).lines.some((l) => /pid \d/.test(l)) ? 0 : without + 1
    if (without > 6) return 'dead'
    if (io.now() >= until) return 'late'
  }
  return 'up'
}

/** Another program holds the port: something answers there, it is not this server, and it still does once this server is stopped. */
async function heldByAnother(
  home: string,
  port: number,
  backend: ReturnType<typeof launchdBackend>,
  isLive: (port: number) => Promise<boolean>,
  io: CliIO,
): Promise<boolean> {
  if (!(await isLive(port))) return false
  const own = await serverComes(() => answers(home), PORT_WAIT_MS, backend, io)
  if (own === 'up') return false
  await backend.stop?.('', '')
  for (const until = io.now() + (own === 'dead' ? 0 : PORT_WAIT_MS); await isLive(port); await io.sleep(500))
    if (io.now() >= until) return true
  return false
}

export async function cmdOwnServer(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  d: OwnServerDeps,
  raw: Record<string, string | undefined>,
): Promise<number> {
  const no = (line: string, code = 1) => {
    io.err(line)
    return code
  }
  const sub = args[0] ?? ''
  if (!['on', 'off', 'status', 'code', 'new-code', 'railway'].includes(sub) || (args.length !== 1 && sub !== 'railway'))
    return no('usage: talos-app own-server on|off|status|code|new-code|railway', 2)
  if ((d.platform ?? process.platform) !== 'darwin')
    return no('talos-app own-server: only the Mac app has a server of its own.')
  if (sub === 'status') {
    const up = await answers(env.home)
    io.out(up ? 'The Talos server on this Mac is running.' : 'The Talos server on this Mac is not running.')
    return up ? 0 : 1
  }
  if (AGENT_VARS.some((v) => raw[v] !== undefined))
    return no('talos-app: this command is run by the Talos app, never from an agent session.')
  if (sub === 'off') {
    const fail = await ownServerOff(env, d)
    if (fail) return no(`The Talos server on this Mac could not be stopped.\n${fail}`)
    if (onOwnServer(env)) forgetAddress(env.home)
    io.out('The Talos server on this Mac is stopped. Its data is kept.')
    return 0
  }

  const p = ownServerPaths(env.home)
  const code = (fresh: boolean): string => {
    ensureDir(p.dir)
    chmodSync(p.dir, 0o700)
    if (fresh || (existsSync(p.code) && io.now() - statSync(p.code).mtimeMs > CODE_MS)) rmSync(p.code, { force: true })
    makeOnce(p.code, () => `${mintJoinCode()}\n`)
    return readOr(p.code).trim()
  }
  if (sub === 'code' || sub === 'new-code') {
    io.out(code(sub === 'new-code'))
    return 0
  }
  if (sub === 'railway') {
    if (movedAway(env.home)) return no(MOVED_AWAY_LINE)
    if (env.relayUrl && !isOwnAddress(env.relayUrl)) return no('This Mac already works with another Talos server.')
    return await cmdOwnServerRailway(p.dir, args.slice(1), io, d.railway ?? {}, () => code(false))
  }
  if (ownServerSwitchedOff(env.home, raw)) return no('talos-app own-server: switched off.')
  if (movedAway(env.home)) return no(MOVED_AWAY_LINE)
  if (env.relayUrl && !isOwnAddress(env.relayUrl)) return no('This Mac already works with another Talos server.')
  const app = validAppPath(env.appBundle)
  const server = d.server ?? (app && join(app, 'Contents/Resources/server'))
  const build = server && readOr(join(server, 'build')).trim()
  if (!server || !build) return no('This copy of the Talos app has no server in it.')
  let live = false
  const { backend, logDir, isLive, userHome } = backendOf(env, d, async () => (live = await answers(env.home, build)))
  const bun = d.bun ?? appBun(env.appBundle, userHome) ?? process.execPath
  const refused = backend.refused?.()
  if (refused) return no(refused)
  const there = readOr(backend.path)
  if (there && !isOurs(there, env.home)) return no('The Talos server on this Mac belongs to another Talos folder.')

  const turnOn = async (): Promise<number> => {
    ensureDir(p.dir)
    chmodSync(p.dir, 0o700)
    const broken = whatIsBroken(env.home, new DeviceStore(paths(env.home).devicesJson).list().length > 0)
    if (broken) {
      const { fail } = (await backend.stop?.('', '')) ?? {}
      if (fail) return no(`The Talos server on this Mac could not be stopped.\n${fail}`)
      // the window first: cut short after this, the next start finds the same damage
      if (broken.data) windowAgain(env.home, new DeviceStore(paths(env.home).devicesJson), io.now())
      io.err(`Damaged, put aside: ${putAside(env.home, broken, io.now())}`)
    }
    // a server that is only now made knows no device: those in the list are of a server this Mac worked with before. First of all, so that
    // a start that is cut short here does it again
    if (!existsSync(p.env) && !existsSync(p.renewed))
      windowAnew(env.home, new DeviceStore(paths(env.home).devicesJson), [])
    makeOnce(p.env, () =>
      Object.entries(defaultKeys())
        .map(([k, v]) => `${k}=${v}\n`)
        .join(''),
    )
    makeOnce(p.tls, () => newCertificate(p.dir))
    // a damaged `port` file: the address in bridge.env is the same one
    const kept = ownServerUrl(env.home) ?? env.relayUrl
    if (kept && !ownServerUrl(env.home)) writeFileAtomic(p.port, `${new URL(kept).port}\n`, 0o600)
    if (!kept || (await heldByAnother(env.home, Number(new URL(kept).port), backend, isLive, io))) {
      let port: number = PORTS[0]
      while (await isLive(port))
        if (++port >= PORTS[0] + PORTS[1]) return no('No free port for the Talos server was found.') // read by OwnServerHost.swift
      writeFileAtomic(p.port, `${port}\n`, 0o600)
    }
    const url = ownServerUrl(env.home) as string
    const publicKey = await d.publicKey()
    const text = ownServerPlist({ bun, server, build, home: env.home, url, publicKey, logs: logDir })
    trimOwnServerLog(logDir)
    const fail = await backend.start(text, { port: Number(new URL(url).port), restart: false, io })
    if (fail) return no(`The Talos server on this Mac could not be started.\n${fail}`)
    const was = live
    if (!was && (await serverComes(() => answers(env.home, build), START_WAIT_MS, backend, io)) !== 'up')
      return no(`The Talos server on this Mac does not answer. Its log: ${join(logDir, LOG_NAME)}`)
    rmSync(p.left, { force: true }) // back from another server
    // only now: a bridge that finds an address connects to it
    if (env.relayUrl !== url) {
      await d.init(url)
      if (env.relayUrl) {
        // it moved to another port: for the window that is another server, and a bridge that runs has the old address
        const devices = new DeviceStore(paths(env.home).devicesJson)
        const [one, ...more] = devices.list()
        if (one?.pubkey_jwk && one.pinned_at && !one.revoked_at && !more.length)
          writeJsonAtomic(p.moved, { id: one.id, pubkey_jwk: one.pubkey_jwk }, 0o600)
        windowAnew(env.home, devices, [])
        askBridgeRestart(env.home)
      }
    }
    // read by OwnServerHost.swift: nothing had to be started
    io.out(
      was
        ? `The Talos server on this Mac was running already: ${url}`
        : `The Talos server on this Mac is running: ${url}`,
    )
    return 0
  }
  let failed = 1
  try {
    failed = await turnOn()
  } finally {
    // this Mac has the chat window and goes on with it: a server that can't start must not be started again and again beside it
    if (failed && !env.relayUrl) await backend.stop?.('', '')
  }
  return failed
}
