// `talos-app enroll-own-window`: the Mac app pairs its own setup window without the four words. The app runs it; nobody
// types it, and it is not in the list of commands. The code stays in this process. The app sends the public half of the
// key its window just made, and this program answers the bridge's question with yes only for exactly that key.
//
// One JSON object per line, both ways, at most 8 KB, no unknown fields. stdout carries these lines and nothing else.
//   to the app:  {"t":"ready","origin"[,"again"|"moved"]}  {"t":"register","device_id","session","device"}
//                then one of {"t":"pinned"}  {"t":"unknown"}  {"t":"manual","why"}
//   from it:     {"t":"key","jwk"[,"sig"|"was"]}  {"t":"registered","ok"}  {"t":"stop"}
// Until the yes is on disk every failure is `manual` (the app goes on with the four words) and the code is withdrawn.
// After it there is only `pinned` or `unknown`. It runs once per Talos home; and once more after each change of server (own-server.ts
// writes PRESS into the mark), but then only for the person's own click, which the app names with `--pressed`: see `spendOnce`.
// And without a click for the one device this Mac trusts already, when that server lost its data (AGAIN in the mark): `ready` names the
// device and a nonce, and the window's key counts only when it is that very key and signed them. Nobody new can get in that way. Not after
// "Sign out": that takes the click again.
// After a move of that server to another port the window has a new key, and the click. `moved` names the device it was before: when it signs
// the nonce with that device's key too (`was`), it is the same window and nobody is told of a new device. Without that all goes on as ever.
import { closeSync, existsSync, openSync, readdirSync, writeSync } from 'node:fs'
import {
  b64urlDecode,
  b64urlEncode,
  bindingMac,
  deriveEnrollAuth,
  deriveEnrollBind,
  deviceIdFromJwk,
  type JwkP256T,
  jcs,
  newEnrollCode,
  randomBytes,
  verifyDeviceProof,
} from '@talos-app/protocol'
import { type BridgeEnv, paths } from './config.ts'
import { type DeviceEntry, DeviceStore } from './devices.ts'
import { type EnrollCli, type EnrollIO, type Made, onProcessSignal, registerCode, writeStdout } from './enroll-cli.ts'
import { AGAIN, EnrollFiles, ownWindowMark, PRESS } from './enroll-files.ts'
import { diskSync, ensureDir, syncDir, writeFileAtomic } from './fsutil.ts'
import { createLogger } from './log.ts'
import { type MovedWindow, movedWindow, ownServerPaths } from './own-server-files.ts'
import { RelayHttpError } from './relay-http.ts'

const TOTAL_MS = 45_000
const STEP_MS = 20_000
const PINNED_WAIT_MS = 30_000
const CODE_MS = 10 * 60_000
const TICK_MS = 50
export const MAX_LINE_BYTES = 8 * 1024
export const OWN_WINDOW_DEVICE_NAME = 'Mac app'
/** Any of these, even empty, means an agent's shell. */
const AGENT_VARS = ['CLAUDECODE', 'TALOS_APP_WORKER_NONCE', 'TALOS_APP_WORKER_THREAD', 'TALOS_SESSION_ROLE']

export type ManualWhy =
  | 'relay'
  | 'bridge'
  | 'devices'
  | 'pending'
  | 'used'
  | 'line'
  | 'closed'
  | 'stopped'
  | 'timeout'
  | 'registration'
  | 'device'
  | 'withdrawn'
  | 'internal'

class Manual extends Error {
  constructor(
    readonly why: ManualWhy,
    readonly from?: unknown,
  ) {
    super(why)
  }
}

/** A status, or an error's code or name, as one short word. Never an error's own text: it could carry the code. */
const safeCause = (e: unknown): string | undefined => {
  if (e instanceof RelayHttpError) return `HTTP ${e.status}`
  const { code, name } = (e ?? {}) as { code?: unknown; name?: unknown }
  return [code, name].find((w): w is string => typeof w === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(w))
}

export type OwnWindowIO = EnrollIO & { err(line: string): void }
export type OwnWindowCli = Pick<EnrollCli, 'http' | 'relayUrl' | 'bridge'>

type AppLine =
  | { t: 'key'; jwk: JwkP256T; sig?: string; was?: string }
  | { t: 'registered'; ok: boolean }
  | { t: 'stop' }
/** The device that is to sign, and what. */
type Signs = { id: string; nonce: string; code_id: string }
type ChildLine =
  | { t: 'ready'; origin: string; again?: Signs; moved?: Signs }
  | {
      t: 'register'
      device_id: string
      session: { code_auth: string }
      device: { device: { id: string; name: string; pubkey_jwk: JwkP256T }; binding: string; code_auth: string }
    }
  | { t: 'pinned' }
  | { t: 'unknown' }
  | { t: 'manual'; why: ManualWhy }

const exactly = (o: unknown, keys: string[]): o is Record<string, unknown> =>
  typeof o === 'object' &&
  o !== null &&
  !Array.isArray(o) &&
  Object.keys(o).length === keys.length &&
  keys.every((k) => Object.hasOwn(o, k))

/** A P-256 coordinate in the one base64url spelling of its 32 bytes. */
const coordinate = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v) && b64urlEncode(b64urlDecode(v)) === v

/** A line from the app, or undefined for anything that is not exactly one of its three messages. */
export function parseAppLine(line: string): AppLine | undefined {
  let m: unknown
  try {
    m = JSON.parse(line)
  } catch {
    return undefined
  }
  if (exactly(m, ['t']) && m.t === 'stop') return { t: 'stop' }
  if (exactly(m, ['t', 'ok']) && m.t === 'registered' && typeof m.ok === 'boolean') return { t: 'registered', ok: m.ok }
  let more: { sig?: string; was?: string } = {}
  if (exactly(m, ['t', 'jwk', 'sig']) && typeof m.sig === 'string') more = { sig: m.sig }
  else if (exactly(m, ['t', 'jwk', 'was']) && typeof m.was === 'string') more = { was: m.was }
  else if (!exactly(m, ['t', 'jwk'])) return undefined
  if (m.t !== 'key') return undefined
  const k = m.jwk
  if (!exactly(k, ['kty', 'crv', 'x', 'y']) || k.kty !== 'EC' || k.crv !== 'P-256') return undefined
  if (!coordinate(k.x) || !coordinate(k.y)) return undefined
  const jwk = { kty: 'EC' as const, crv: 'P-256' as const, x: k.x, y: k.y }
  return { t: 'key', jwk, ...more }
}

/** stdin as lines. One that is too long is kept as null: a bad line, whatever it holds. */
export class Lines {
  readonly queue: (string | null)[] = []
  closed = false
  private rest = Buffer.alloc(0)

  constructor(private readonly input: NodeJS.ReadableStream) {
    input.on('data', this.data)
    input.on('end', this.end)
    input.on('close', this.end)
    input.on('error', this.end)
  }

  private readonly data = (chunk: Buffer | string) => {
    let buf = Buffer.concat([this.rest, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
    for (let nl = buf.indexOf(10); nl >= 0; nl = buf.indexOf(10)) {
      this.queue.push(nl > MAX_LINE_BYTES ? null : buf.subarray(0, nl).toString('utf8'))
      buf = buf.subarray(nl + 1)
    }
    if (buf.length > MAX_LINE_BYTES) {
      this.queue.push(null)
      buf = Buffer.alloc(0)
    }
    this.rest = buf
  }

  private readonly end = () => {
    this.closed = true
  }

  stop() {
    this.input.off('data', this.data)
    this.input.pause()
  }
}

type Run = {
  env: BridgeEnv
  io: OwnWindowIO
  cli: OwnWindowCli
  input: NodeJS.ReadableStream
  files: EnrollFiles
  say(line: ChildLine): void
  startedAt: number
  /** The person clicked Connect this Mac for this run. */
  pressed: boolean
  /** The device this Mac trusts already, which the server has to be told of again. */
  again?: DeviceEntry
  /** The device this window was at the earlier port, once it has signed for it. */
  was?: MovedWindow
  made: Made
  lines?: Lines
  /** The yes is on disk: from here on nothing is withdrawn and nothing says `manual`. */
  yes: boolean
}

/** The one time a step may take, never past the whole run's. */
const stepEnd = (run: Run) => Math.min(run.io.now() + STEP_MS, run.startedAt + TOTAL_MS)

/** Throws unless the app has said nothing more, is still there, and there is time left. */
function quiet(run: Run, lines: Lines, until = run.startedAt + TOTAL_MS) {
  const extra = lines.queue[0]
  if (extra !== undefined) {
    throw new Manual(extra !== null && parseAppLine(extra)?.t === 'stop' ? 'stopped' : 'line')
  }
  if (lines.closed) throw new Manual('closed')
  if (run.io.now() >= until) throw new Manual('timeout')
}

/** The app's next line, which must be the one kind this step takes, with nothing behind it. */
async function expectLine<T extends AppLine['t']>(run: Run, lines: Lines, t: T): Promise<Extract<AppLine, { t: T }>> {
  const until = stepEnd(run)
  for (;;) {
    if (run.io.now() >= until) throw new Manual('timeout')
    const line = lines.queue.shift()
    if (line !== undefined) {
      const m = line === null ? undefined : parseAppLine(line)
      if (m?.t === 'stop') throw new Manual('stopped')
      if (m?.t !== t || lines.queue.length) throw new Manual('line')
      return m as Extract<AppLine, { t: T }>
    }
    if (lines.closed) throw new Manual('closed')
    await run.io.sleep(TICK_MS)
  }
}

/** The window's click makes it a new one: nobody is trusted any more, and the one run is there again. */
function forgetWindow(env: BridgeEnv) {
  const p = paths(env.home)
  writeFileAtomic(p.ownWindowUsed, `${PRESS}\n`, 0o600, { durable: true })
  new DeviceStore(p.devicesJson).replaceAll([])
}

/** The relay's origin, which the app compares with the one on its button. An address with more than that is refused. */
function relayOrigin(cli: OwnWindowCli): string {
  try {
    const u = new URL(cli.relayUrl())
    if (u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password) return u.origin
  } catch {
    // no address, or one the CLI refuses
  }
  throw new Manual('relay')
}

/** Any code or question on disk, whatever its age. A folder that cannot be read counts as one. */
function somethingPending(dir: string): boolean {
  try {
    return readdirSync(dir).some((f) => f.endsWith('.json') && !f.endsWith('.again.json'))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/** Takes the home's one run: the file is created exclusively and is on disk, with its folder, before any code is. */
function spendOnce(home: string, at: string, pressed: boolean) {
  try {
    if (pressed && ownWindowMark(paths(home).ownWindowUsed) === PRESS) {
      writeFileAtomic(paths(home).ownWindowUsed, `${at} again\n`, 0o600, { durable: true })
      return syncDir(home)
    }
    const fd = openSync(paths(home).ownWindowUsed, 'wx', 0o600)
    try {
      writeSync(fd, `${at}\n`)
      diskSync.fsync(fd)
    } finally {
      closeSync(fd)
    }
    syncDir(home)
  } catch (e) {
    throw new Manual('used', e)
  }
}

/** The device the mark names, while it is the only one this Mac trusts. Its place here stays: the server alone forgot it. */
function trustedAlready(env: BridgeEnv): DeviceEntry | undefined {
  const p = paths(env.home)
  const mark = ownWindowMark(p.ownWindowUsed)
  const [only, ...more] = new DeviceStore(p.devicesJson).list()
  return !more.length && only?.pinned_at && !only.revoked_at && only.pubkey_jwk && mark === `${AGAIN}${only.id}`.trim()
    ? only
    : undefined
}

/** Nothing here has a device (but `again`) or a code yet. Read from disk each time it is asked. */
function mustBeFirst(env: BridgeEnv, again?: DeviceEntry) {
  const p = paths(env.home)
  const devices = new DeviceStore(p.devicesJson)
  const first = again ? sameKey(trustedAlready(env)?.pubkey_jwk, again.pubkey_jwk) : devices.list().length === 0
  if (devices.isCorrupt() || !first) throw new Manual('devices')
  if (somethingPending(p.enrollPending)) throw new Manual('pending')
}

/**
 * A new code, kept in this process and its file, its hash registered at the relay. The one run is spent as late as it
 * can be: after everything that can be tried here (the key included), and before any code exists.
 */
async function register(run: Run, lines: Lines): Promise<{ code: string; codeId: string }> {
  let http: Awaited<ReturnType<OwnWindowCli['http']>>
  try {
    http = await run.cli.http()
    ensureDir(run.files.dir)
  } catch (e) {
    throw new Manual('relay', e)
  }
  quiet(run, lines)
  mustBeFirst(run.env, run.again) // again: the key took a while to load
  const now = run.io.now()
  const at = new Date(now).toISOString()
  if (!run.again) spendOnce(run.env.home, at, run.pressed) // `again` lets one key in, however often it is tried
  const code = newEnrollCode()
  const pending = {
    own_window_code: code,
    created_at: at,
    expires_at: new Date(now + CODE_MS).toISOString(),
  }
  try {
    return { code, codeId: await registerCode(http, run.files, code, pending, run.made) }
  } catch (e) {
    throw new Manual('relay', e)
  }
}

type Asked = { codeId: string; id: string; jwk: JwkP256T }

const sameKey = (a: JwkP256T | undefined, b: JwkP256T | undefined) =>
  a !== undefined && b !== undefined && jcs(a) === jcs(b)

/** Waits for the bridge's question and says yes to it, only if it is about the app's own key. */
async function sayYes(run: Run, lines: Lines, { codeId, id, jwk }: Asked) {
  const until = stepEnd(run)
  for (;;) {
    quiet(run, lines, until)
    // from this read to the write there is no await: what was compared is what is answered
    const c = run.files.readConfirm(codeId)
    if (c) {
      if (c.device_id !== id || !sameKey(c.pubkey_jwk, jwk)) throw new Manual('device')
      try {
        // the key goes into the yes: the bridge pins only if its question still holds this one
        const answer = { yes: true, device_id: id, pubkey_jwk: jwk, ...(run.was ? { was: run.was.id } : {}) }
        run.files.writeAnswer(codeId, answer)
      } catch (e) {
        if (!run.files.readAnswer(codeId)?.yes) throw e
      }
      run.yes = true
      return
    }
    if (!run.files.readPending(codeId)) throw new Manual('withdrawn')
    await run.io.sleep(TICK_MS)
  }
}

/** After the yes: only waits for the live bridge's own record of the pin. */
async function waitForPin(run: Run, { codeId, id, jwk }: Asked): Promise<'pinned' | 'unknown'> {
  const until = run.io.now() + PINNED_WAIT_MS
  for (;;) {
    // the bridge writes the pin before it removes the code's files, so the code is looked at first
    const gone = !run.files.readPending(codeId)
    const d = new DeviceStore(paths(run.env.home).devicesJson).get(id)
    if (d?.pinned_at && !d.revoked_at && sameKey(d.pubkey_jwk, jwk)) return 'pinned'
    if (gone || run.io.now() >= until) return 'unknown'
    await run.io.sleep(TICK_MS)
  }
}

async function attempt(run: Run): Promise<'pinned' | 'unknown'> {
  const origin = relayOrigin(run.cli)
  if (run.cli.bridge().level !== 'ok') throw new Manual('bridge')
  const again = trustedAlready(run.env)
  const signedOut = existsSync(ownServerPaths(run.env.home).signedOut)
  if (again && !run.pressed && !signedOut) run.again = again
  // the click is for a window that lost its key: as after a change of server, it is a new one
  else if (again && run.pressed) forgetWindow(run.env)
  mustBeFirst(run.env, run.again)

  run.lines = new Lines(run.input)
  const lines = run.lines
  const { code, codeId } = await register(run, lines)
  quiet(run, lines)
  const nonce = b64urlEncode(randomBytes(32))
  const moved = run.again ? undefined : movedWindow(run.env.home)
  const signs = (d: { id: string }): Signs => ({ id: d.id, nonce, code_id: codeId })
  run.say({
    t: 'ready',
    origin,
    ...(run.again ? { again: signs(run.again) } : moved ? { moved: signs(moved) } : {}),
  })

  const { jwk, sig, was } = await expectLine(run, lines, 'key')
  let id: string
  try {
    id = await deviceIdFromJwk(jwk)
  } catch {
    throw new Manual('line') // no point on the curve
  }
  if (run.again) {
    const signed = await verifyDeviceProof(jwk, { nonce, codeId, deviceId: id, sig: sig ?? '' })
    if (!signed || id !== run.again.id || !sameKey(run.again.pubkey_jwk, jwk)) throw new Manual('device')
  }
  if (moved && was && (await verifyDeviceProof(moved.pubkey_jwk, { nonce, codeId, deviceId: moved.id, sig: was })))
    run.was = moved
  quiet(run, lines)
  const codeAuth = deriveEnrollAuth(code)
  run.say({
    t: 'register',
    device_id: id,
    session: { code_auth: codeAuth },
    device: {
      device: { id, name: OWN_WINDOW_DEVICE_NAME, pubkey_jwk: jwk },
      binding: bindingMac(deriveEnrollBind(code), id, jwk),
      code_auth: codeAuth,
    },
  })
  if (!(await expectLine(run, lines, 'registered')).ok) throw new Manual('registration')
  await sayYes(run, lines, { codeId, id, jwk })
  return waitForPin(run, { codeId, id, jwk })
}

/** Before the yes: an open question is answered no, else the code's file goes. After it: nothing. */
function withdraw(run: Run) {
  const codeId = run.made.codeId
  if (!codeId || run.yes) return
  try {
    const c = run.files.readConfirm(codeId)
    if (c) run.files.writeAnswer(codeId, { yes: false, device_id: c.device_id })
    else run.files.cancel(codeId)
  } catch {
    // a no that cannot be written: `cancel` takes the code's file alone, so the bridge finds a question without a code,
    // refuses it and tells the relay
    run.files.cancel(codeId)
  }
}

export async function cmdOwnWindow(
  env: BridgeEnv,
  args: string[],
  io: OwnWindowIO,
  cli: OwnWindowCli,
  raw: Record<string, string | undefined>,
  input: NodeJS.ReadableStream = process.stdin,
): Promise<number> {
  if (AGENT_VARS.some((v) => raw[v] !== undefined)) {
    io.err('talos-app: this command is run by the Talos app, never from an agent session.')
    return 1
  }
  const pressed = args[0] === '--pressed'
  if (args.length > (pressed ? 1 : 0)) {
    io.err('talos-app: this command takes no arguments but --pressed.')
    return 1
  }
  const run: Run = {
    env,
    io,
    cli,
    input,
    files: new EnrollFiles(paths(env.home).enrollPending),
    say: (line) => (io.emit ?? writeStdout)(JSON.stringify(line)),
    startedAt: io.now(),
    pressed,
    made: {},
    yes: false,
  }
  const release = (io.onSignal ?? onProcessSignal)(['SIGTERM', 'SIGHUP'], () => withdraw(run))
  try {
    const end = await attempt(run)
    // the server knows the window again: from now on this way is closed as after any other run
    if (run.again && end === 'pinned')
      writeFileAtomic(paths(env.home).ownWindowUsed, `${new Date(io.now()).toISOString()} again\n`, 0o600)
    run.say({ t: end })
    return end === 'pinned' ? 0 : 1
  } catch (e) {
    const why = e instanceof Manual ? e.why : 'internal'
    // the reason's one word only: an error's own text could carry the code or what was made from it
    io.err(`talos-app: own window stopped (${why})`)
    withdraw(run)
    try {
      run.say(run.yes ? { t: 'unknown' } : { t: 'manual', why })
    } catch {
      // the app has gone: a closed pipe is a no to it too
    }
    // last, so it can never hold up the withdrawal. bridge.log can reach a signed-in page: words and codes only
    try {
      createLogger(env.home).warn('own window stopped', { why, cause: safeCause(e instanceof Manual ? e.from : e) })
    } catch {
      // the log cannot be opened: the run ends as it would have
    }
    return 1
  } finally {
    release()
    run.lines?.stop()
  }
}
