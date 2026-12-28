// `talos-app` CLI (spec 4.8). It never opens the bridge's relay socket (4.10): it reads files, or asks the live bridge on hub.sock
// for a named operation that the bridge signs (cli-link.ts, cli-ops.ts). Only `enroll`, `enroll-own-window` and `rotate` load bridge.key.

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DeviceId, type Frame, HookDigestFrame, PHONE_NEEDS_SERVER, signRotation } from '@talos-app/protocol'
import { appManagedMessage } from './app-managed.ts'
import { certifyRotation, rotationsProblem } from './attest.ts'
import { Bridge } from './bridge.ts'
import { CHANNEL_OFF_TEXT, launchEnv } from './claude-env.ts'
import { BridgeRefusedError, BridgeRelay, callBridge, proofFromEnv, type RelayCalls } from './cli-link.ts'
import { LAST_DEVICE } from './cli-ops.ts'
import { cloneInstallArgv, cloneInstallWords } from './clone-install.ts'
import { checkCodex, runCodex } from './codex.ts'
import { assertSecureRelayUrl, type BridgeEnv, defaultHome, loadEnv, paths } from './config.ts'
import { parseConfig } from './config-file.ts'
import { seedConfig } from './config-seed.ts'
import { DeviceStore } from './devices.ts'
import { cmdEnroll, type EnrollCli } from './enroll-cli.ts'
import { cmdEvents } from './events.ts'
import { ensureDir, readJsonFile, removeFile, writeFileAtomic } from './fsutil.ts'
import { withGuardsSettings } from './guards/install.ts'
import { openHistory } from './history-store.ts'
import {
  commitRotation,
  ensureBridgeKey,
  type KeyMaterial,
  loadBridgeKey,
  loadKeyFile,
  type PublicKeyInfo,
  prepareRotation,
  readKeyPublic,
} from './keys.ts'
import { hasTalosKit, isOwnFourNames, isPlainFolder, noKitMessage, recordPlainFolder } from './kit-marker.ts'
import { formatLogLine, tailLines } from './log-tail.ts'
import { installMcp, mcpEntry, mcpProtectedRoots, readMcpEntry } from './mcp-config.ts'
import { hookDigestNotification } from './notify.ts'
import { onOwnServer, ownPhoneReady } from './own-server-files.ts'
import { say } from './owner-words.ts'
import { readHidden } from './peer/read-hidden.ts'
import {
  AskRulesError,
  describePlan,
  headlessWarning,
  planAskRules,
  settingsPath,
  writePlan,
} from './permission/ask-rules.ts'
import { ownerHost } from './platform.ts'
import { redact } from './redact.ts'
import { RelayHttp, RelayHttpError } from './relay-http.ts'
import { feedDeps, relayReleaseReport } from './release-feed.ts'
import { runCommand } from './run-command.ts'
import { cmdSchedules } from './schedules/cli.ts'
import { hostLabel } from './schedules/discovery.ts'
import { releaseCheckout, type SourceStamp, stampName } from './source-stamp.ts'
import { type BridgeLiveness, bridgeLiveness, readStatusFile, runningBridge } from './status-file.ts'
import { mainTee } from './subagent-tee.ts'
import {
  describeTeePlan,
  planSubagentTee,
  TeeInstallError,
  type TeePlan,
  teeCommand,
  writeTeePlan,
} from './subagent-tee-install.ts'
import { agentUnlessLocked, terminalOnly, unknownSubcommand, usageText } from './talos.ts'
import { homeFor } from './test-run.ts'
import { cmdTheme } from './theme-cli.ts'
import { AnswerLostError, BridgeNotRunningError } from './transport.ts'
import { cmdTrust } from './trust-cli.ts'
import { checkoutProblemVia, NO_GIT, updaterGit } from './updater-git.ts'
import { cmdV2 } from './v2-cli.ts'
import { BRIDGE_COMMIT, BRIDGE_VERSION, commitReport, resolveVersion, versionSkew } from './version.ts'
import { fenceOffFor, isThreadCaller, threadOfCaller, workerCliRefusal } from './worker/cli-refusal.ts'

export type CliIO = {
  /** False when stdin or stdout is not a terminal. Absent (a test's io) counts as a terminal. */
  isTerminal?: boolean
  out(line: string): void
  err(line: string): void
  /** Asks a question on the terminal and returns the answer line. */
  prompt(question: string): Promise<string>
  sleep(ms: number): Promise<void>
  now(): number
  /** `enroll --json`: one event line, written at once. Absent: a synchronous write to stdout (enroll-cli.ts). */
  emit?(line: string): void
  /** Asks for a secret on the terminal without echoing it (`peer add`). Absent: `prompt`. */
  readSecret?(question: string): Promise<string>
  /** `supervise`: how a process's start time is read for the lock check (a test replaces `ps`). */
  lockStartOf?(pid: number): string | null
}

const BRIDGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_DIR = resolve(BRIDGE_DIR, '..', '..')

class CliError extends Error {}

/** What a command says when the extra lock keeps the Talos home read-only from where it runs. */
const READ_ONLY_HOME = "This lock is on, so I'll ask Talos to change that setting."

function needRelay(env: BridgeEnv): string {
  if (!env.relayUrl) throw new CliError('TALOS_APP_RELAY_URL is not set (run: talos-app init --relay-url <url>)')
  try {
    assertSecureRelayUrl(env.relayUrl)
  } catch (e) {
    throw new CliError((e as Error).message)
  }
  return env.relayUrl
}

/** The public half of a key file, or undefined when it is missing or damaged (the callers only name the key). */
function readPublicOrUndefined(path: string): PublicKeyInfo | undefined {
  try {
    return readKeyPublic(path)
  } catch {
    return undefined
  }
}

/**
 * The relay calls of every command that runs while an agent exists: the live bridge makes them, signed with its own key
 * (cli-link.ts, cli-ops.ts), so these commands never load bridge.key. With no live bridge they say so and send nothing.
 */
async function httpFor(env: BridgeEnv, answerMs?: number, terminal?: boolean): Promise<RelayCalls> {
  const proof = proofFromEnv(env)
  return new BridgeRelay(paths(env.home).hubSock, {
    ...(proof ? { proof } : {}),
    ...(answerMs !== undefined ? { timeoutMs: answerMs } : {}),
    ...(terminal ? { terminal: true } : {}),
  })
}

/**
 * The commands that run with no agent to ask keep the key: `enroll` and `enroll-own-window` (first setup) and `rotate` (the
 * owner runs it in a terminal; it swaps the key itself). Nothing else may call this (key-less-cli.test.ts audits it).
 */
async function httpWithKey(env: BridgeEnv) {
  const key = await loadBridgeKey(paths(env.home))
  return new RelayHttp(needRelay(env), () => key)
}

// ---- the bridge and the relay, as this Mac sees them (D55, D56) -------------------------------------------------------

type Level = 'ok' | 'warn'

/** One plain sentence on what status.json says, and whether it is good news. */
export function describeBridge(l: BridgeLiveness): { level: Level; text: string } {
  const ago = (ms: number) =>
    ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`
  switch (l.state) {
    case 'none':
      return {
        level: 'warn',
        text: 'no status.json: no bridge has run here since this update, or none is running. Start your agent with: talos-app start (a bridge that was already running needs a restart to start writing it)',
      }
    case 'live':
      return l.relayConnected
        ? {
            level: 'ok',
            text: `live (pid ${l.status.pid}), connected to the relay${l.status.relay.last_connect_at ? ` since ${l.status.relay.last_connect_at}` : ''}, ${l.status.queue_depth} queued`,
          }
        : {
            level: 'warn',
            text: `live (pid ${l.status.pid}) but not connected to the relay${l.status.relay.last_close_code != null ? ` (last close code ${l.status.relay.last_close_code})` : ''}. ${l.status.relay.trouble ? `${l.status.relay.trouble.reason} ${l.status.relay.trouble.fix}` : 'It retries on its own; if this stays, run: talos-app doctor'}`,
          }
    case 'stale':
      return {
        level: 'warn',
        text: `status.json stopped updating ${ago(l.ageMs)} ago while pid ${l.status.pid} is still running. The bridge is stuck or your agent is frozen; restart it`,
      }
    case 'dead':
      return {
        level: 'warn',
        text: `the bridge is not running (pid ${l.status.pid} is gone; last wrote ${ago(l.ageMs)} ago). Start it with: talos-app start`,
      }
    case 'superseded': {
      const why = l.status.relay.trouble
      // still held by the other one: the row has said why. Anything else is why this one can't take its place back.
      const more = !why
        ? ''
        : why.cause === 'superseded'
          ? `. ${why.fix}`
          : `. This one can't connect to the relay now. ${why.reason} ${why.fix}`
      return {
        level: 'warn',
        text: `pid ${l.status.pid} was replaced by another bridge with the same key. Only the newest one receives app messages${more}`,
      }
    }
  }
}

/** The relay refuses a signature more than 2 minutes off; past this much difference we blame the clock, not the key. */
const CLOCK_SKEW_LIMIT_MS = 90_000

/**
 * What to tell the owner when the relay answers 401 to this Mac's signed call. Every signed-call failure is the same bare 401
 * (unknown key, a clock past 120 s off, a replayed nonce), so the relay's own `Date` header decides: if this Mac's clock
 * disagrees with it, the clock is the problem and redeploying Railway would not help.
 */
export async function keyRefusedHint(
  env: BridgeEnv,
  e?: RelayHttpError,
  localNowMs = Date.now(),
  viaRunningBridge = false,
): Promise<string> {
  if (e?.serverDate !== undefined) {
    const skew = localNowMs - e.serverDate
    if (Math.abs(skew) > CLOCK_SKEW_LIMIT_MS) {
      const mins = Math.round(Math.abs(skew) / 60_000)
      return say({
        mac: `The relay turned away this Mac's request, and this Mac's clock is about ${mins} minute${mins === 1 ? '' : 's'} ${skew > 0 ? 'ahead of' : 'behind'} the relay's. The relay refuses requests more than 2 minutes off. Fix: set this Mac's date and time to automatic (System Settings > General > Date & Time), then run this again. The key itself is probably fine.`,
        linux: `The relay turned away this computer's request, and this computer's clock is about ${mins} minute${mins === 1 ? '' : 's'} ${skew > 0 ? 'ahead of' : 'behind'} the relay's. The relay refuses requests more than 2 minutes off. Fix: set this computer's date and time to automatic (timedatectl set-ntp true), then run this again. The key itself is probably fine.`,
      })
    }
  }
  // Only for a call the RUNNING bridge signed (enroll signs with the key on disk, so its 401 is about that key). A key file newer than the bridge's start: the bridge signs with the key it loaded then (a join --replace or a rotate
  // changed the file since), so the relay is refusing the OLD key and nothing is wrong on Railway.
  const startedAt = Date.parse(readStatusFile(paths(env.home).status)?.started_at ?? '')
  const keyAt = (() => {
    try {
      return statSync(paths(env.home).bridgeKey).mtimeMs
    } catch {
      return undefined
    }
  })()
  if (viaRunningBridge && Number.isFinite(startedAt) && keyAt !== undefined && keyAt > startedAt)
    return `Talos is still using the old key: ${say({ mac: "this Mac's", linux: "this computer's" })} key changed after Talos started. Restart the agent (Restart agent, in the Talos menu or on your phone; quitting the app alone does not do it), then run this again. Nothing needs changing on the relay.`
  return `Your server turned away ${say({ mac: "this Mac's", linux: "this computer's" })} key. Ask whoever runs your server to check the key. For details to send them, run talos-app doctor --key-details.`
}

export type RelayAuth =
  | { ok: true }
  | { ok: false; refused: boolean; message: string; notRunning?: true; noAnswer?: true; threadSession?: true }

/** How long status and doctor wait for the bridge to answer a relay check: longer than a healthy relay call, far shorter than a stuck bridge. */
export const RELAY_CHECK_WAIT_MS = 20_000

/** Proves the relay accepts THIS Mac: one signed, read-only call (GET /bridge/digest?since=<now>, 401 on a refused key). */
export async function probeRelayAuth(
  env: BridgeEnv,
  nowMs: number,
  answerMs = RELAY_CHECK_WAIT_MS,
): Promise<RelayAuth> {
  if (!env.relayUrl) return { ok: false, refused: false, message: 'No server address is set.' }
  // a thread session may only post into its own thread on the bridge's socket, so this check is Main's to make (it changes nothing)
  if (proofFromEnv(env))
    return {
      ok: false,
      refused: false,
      threadSession: true,
      message: 'a thread session does not make this check; Main does',
    }
  const http = await httpFor(env, answerMs)
  try {
    await http.getDigest(new Date(nowMs).toISOString())
    return { ok: true }
  } catch (e) {
    if (e instanceof BridgeNotRunningError)
      return {
        ok: false,
        refused: false,
        notRunning: true,
        message: "Talos isn't running on this computer, so the relay was not asked",
      }
    if (e instanceof AnswerLostError)
      return {
        ok: false,
        refused: false,
        noAnswer: true,
        message: 'Talos did not answer in time, so the relay was not checked',
      }
    if (e instanceof RelayHttpError && e.status === 401)
      return { ok: false, refused: true, message: await keyRefusedHint(env, e, Date.now(), true) }
    if (e instanceof RelayHttpError)
      return { ok: false, refused: false, message: `the relay answered ${e.status} to a signed call` }
    return { ok: false, refused: false, message: `could not ask the relay: ${(e as Error).message}` }
  }
}

/**
 * The QR as text lines, or undefined when it cannot be drawn. `uqr` is loaded only here: an install that pulled this
 * code without running `pnpm install` has no uqr in node_modules, and every other command (doctor, status, post, the Mac
 * app's sign-in, scheduled jobs) must keep working.
 */
export async function renderQr(
  link: string,
  load: () => Promise<typeof import('uqr')> = () => import('uqr'),
): Promise<string[] | undefined> {
  try {
    const { renderUnicodeCompact } = await load()
    return renderUnicodeCompact(link, { border: 1 }).split('\n')
  } catch {
    return undefined
  }
}

// ---- init ------------------------------------------------------------------------------------------------------

async function cmdInit(env: BridgeEnv, args: string[], io: CliIO) {
  const { values } = parseArgs({
    args,
    options: { 'relay-url': { type: 'string' }, config: { type: 'string' } },
    strict: true,
  })
  const relayUrl = values['relay-url'] ?? env.relayUrl
  // With no relay yet (a new install before Join) init writes the settings only: the bridge runs local-only, and the key is made
  // when a relay is first set (init --relay-url, or Join), so there is never a key without a relay to answer for it.
  if (relayUrl)
    try {
      assertSecureRelayUrl(relayUrl)
    } catch (e) {
      throw new CliError((e as Error).message)
    }
  const which = values.config ?? 'default'
  if (which !== 'default' && which !== 'five-threads') throw new CliError('--config must be default or five-threads')
  const p = paths(env.home)
  for (const d of [p.home, p.media, p.approved, p.enrollPending]) ensureDir(d)
  const key = relayUrl ? await ensureBridgeKey(p) : undefined
  // A new install (no config.json and no supervisor.json yet) starts Main and threads on the SDK (`sdk_default`; on Linux/WSL only
  // the file changes it, docs/bridge.md); a supervisor.json already there means an upgrade that keeps what it had. An existing
  // config.json is never touched.
  let wrote = false
  try {
    wrote = seedConfig(p.configJson, {
      which,
      sdkDefault: !existsSync(join(env.home, 'supervisor.json')),
      nowMs: io.now(),
    })
  } catch (e) {
    throw new CliError((e as Error).message)
  }
  io.out(wrote ? `wrote ${p.configJson}` : `kept ${p.configJson} (already there)`)
  if (!relayUrl || !key) {
    io.out('no relay yet: the bridge runs on this machine only. Add one later: talos-app init --relay-url <url>')
    return
  }
  // bridge.env: set TALOS_APP_RELAY_URL, keep every other line
  const lines = existsSync(p.envFile)
    ? readFileSync(p.envFile, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l !== '')
    : []
  const had = env.relayUrl?.replace(/\/+$/, '')
  const kept = lines.filter((l) => !/^\s*(export\s+)?TALOS_APP_RELAY_URL\s*=/.test(l))
  writeFileAtomic(p.envFile, `${[...kept, `TALOS_APP_RELAY_URL=${relayUrl.replace(/\/+$/, '')}`].join('\n')}\n`, 0o600)
  io.out(key.created ? 'created bridge key' : 'kept the existing bridge key')
  io.out('Paste this into the relay environment (BRIDGE_PUBKEY):')
  io.out(`BRIDGE_PUBKEY=${key.publicKeyB64}`)
  if (had !== relayUrl.replace(/\/+$/, '')) io.out((await import('./init-relay-line.ts')).relayPickupLine(env.home))
}

const ownServerDeps = (env: BridgeEnv, io: CliIO, deps: CliDeps): import('./own-server.ts').OwnServerDeps => ({
  ...deps.ownServer,
  publicKey: async () => (await ensureBridgeKey(paths(env.home))).publicKeyB64,
  init: (url) => cmdInit(env, ['--relay-url', url], { ...io, out: () => {} }),
})

async function cmdJoinFrom(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  deps: CliDeps,
  raw: Record<string, string | undefined>,
) {
  const leavesOwn = onOwnServer(env)
  const had = leavesOwn ? new DeviceStore(paths(env.home).devicesJson).list() : []
  const code = await (await import('./join-cli.ts')).cmdJoin(env, args, io, {
    ...deps.join,
    init: async (relayUrl) => cmdInit(env, ['--relay-url', relayUrl], { ...io, out: () => {} }),
    fromAgent: Boolean(raw.CLAUDECODE || raw.TALOS_APP_WORKER_NONCE),
    devAllowed: raw.TALOS_APP_JOIN_DEV === '1',
    leavesOwn,
  })
  await (await import('./own-server.ts')).ownServerAfterJoin(env, io, ownServerDeps(env, io, deps), raw, leavesOwn, had)
  return code
}

const yes = (a: string) => /^\s*y(es)?\s*$/i.test(a)

// ---- enroll (enroll-cli.ts) ------------------------------------------------------------------------------------

function enrollCli(env: BridgeEnv, io: CliIO, deps: CliDeps): EnrollCli {
  const p = paths(env.home)
  return {
    http: () => httpWithKey(env), // enroll runs before any agent exists, so no bridge can sign for it
    relayUrl: () => needRelay(env),
    bridgeKeyB64: async () => {
      const k = readKeyPublic(paths(env.home).bridgeKey)
      if (!k) throw new Error(`no bridge key at ${paths(env.home).bridgeKey}; run: talos-app init --relay-url <url>`)
      return k.publicKeyB64
    },
    bridge: () => describeBridge(bridgeLiveness(p.status, io.now(), deps.alive)),
    renderQr: (t) => renderQr(t),
    keyRefusedHint: (e) => keyRefusedHint(env, e),
    fail: (m) => new CliError(m),
    macName: () => hostLabel(), // the Mac's own name, for the phone's list: in the link only
  }
}

// ---- devices / rotate --------------------------------------------------------------------------------------------

async function cmdDevices(env: BridgeEnv, args: string[], io: CliIO) {
  const store = new DeviceStore(paths(env.home).devicesJson)
  if (args[0] === 'revoke') {
    const id = args[1]
    if (!id || !DeviceId.safeParse(id).success) throw new CliError('usage: talos-app devices revoke <device id>')
    // never the last approved device, before anything is marked: the bridge holds the same rule for a line that skips this command
    const target = store.get(id)
    if (target && !target.revoked_at && !store.list().some((d) => d.id !== id && d.pinned_at && !d.revoked_at))
      throw new CliError(LAST_DEVICE)
    try {
      store.revoke(id, new Date(io.now()).toISOString())
    } catch (e) {
      throw new CliError((e as Error).message)
    }
    io.out(`marked ${id} revoked in devices.json`)
    try {
      const r = await (await httpFor(env, undefined, io.isTerminal !== false)).revokeDevice(id)
      io.out("the relay ended that device's sessions")
      // Only a relay that reports it says so; an older one is silent, which this does not read as "not shared".
      if (r?.shared_passkey === true)
        io.out(
          'Warning: that device shares its passkey with another device of yours. The passkey is NOT revoked: it still signs in for the other device, and for anyone who can unlock it (a synced keychain). To remove the passkey, revoke every device that uses it, then set them up again.',
        )
    } catch (e) {
      if (e instanceof BridgeNotRunningError)
        throw new CliError(
          "This device is marked removed here, but Talos isn't running, so the server hasn't been told yet. Start Talos and run this again to finish.",
        )
      if (e instanceof BridgeRefusedError && e.code === 'removal_owed') throw new CliError(e.message)
      throw new CliError(
        `revoked locally, but the relay call failed: ${(e as Error).message}. Run it again when the relay is reachable.`,
      )
    }
    return
  }
  if (store.isCorrupt())
    throw new CliError('devices.json is unreadable; fix or restore it (no device is trusted until then)')
  const list = store.list()
  if (args.includes('--json')) {
    // for the Mac app: the devices that are trusted now, and nothing of their keys
    io.out(JSON.stringify({ devices: list.filter((d) => !d.revoked_at).map(({ id, name }) => ({ id, name })) }))
    return
  }
  if (!list.length) io.out('no devices pinned')
  for (const d of list) {
    const words = d.fingerprint?.join(' ') ?? ''
    io.out(
      `${d.id}  ${d.revoked_at ? 'REVOKED ' : 'pinned  '} ${d.name}${words ? `  [${words}]` : ''}${d.pinned_at ? `  ${d.pinned_at}` : ''}`,
    )
  }
}

/** `rotate` and a join must not run at once: rotate takes the join lock, and refuses while a join's change is unfinished. */
async function cmdRotateGuarded(env: BridgeEnv, args: string[], io: CliIO) {
  if (args.length > 0) return cmdRotate(env, args, io) // its own usage text; nothing is taken for a call that is not `rotate`
  let release: () => void
  try {
    release = await (await import('./join-cli.ts')).rotateGuard(paths(env.home))
  } catch (e) {
    throw new CliError(`rotate is not run now: ${(e as Error).message}. bridge.key is unchanged.`)
  }
  try {
    return await cmdRotate(env, args, io)
  } finally {
    release()
  }
}

async function cmdRotate(env: BridgeEnv, args: string[], io: CliIO) {
  // nothing is written or sent for a call that is not exactly `rotate`: a new key pair is the first thing it makes
  if (args.length > 0) {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
      io.out(
        'usage: talos-app rotate   (no arguments: makes a new bridge key, has the relay accept it, then switches to it)',
      )
      return
    }
    throw new CliError('usage: talos-app rotate (it takes no arguments)')
  }
  const p = paths(env.home)
  const http = await httpWithKey(env) // the owner's own terminal, no bridge: rotate swaps the key itself
  const nowS = Math.floor(io.now() / 1000)
  // Before anything changes: a rotation certificate names the relay (BYOR phase 4). A 404 is an older relay, which has no BYOR
  // phone to tell; a descriptor that cannot be read is NOT that, so the rotation does not start.
  const desc = await http.descriptor()
  if (desc.kind === 'unavailable')
    throw new CliError(
      "could not read the relay's descriptor (/.well-known/talos-relay), which a rotation certificate for your phones needs. bridge.key is unchanged; try again when the relay is reachable.",
    )
  const relayId = desc.kind === 'found' ? desc.descriptor.relay_id : undefined
  const damaged = relayId ? rotationsProblem(p.bridgeRotations) : null
  if (damaged)
    throw new CliError(
      `${damaged}. Fix or move it, then run rotate again. bridge.key is unchanged and nothing was sent.`,
    )
  const certify = async (from: KeyMaterial, to: string) => {
    if (!relayId) return
    try {
      await certifyRotation(p, relayId, from, to)
    } catch (e) {
      throw new CliError(
        `could not write the rotation certificate (${(e as Error).message}). bridge.key is unchanged; try again.`,
      )
    }
  }
  const switched = (keyId: string, newPubkey: string) => {
    io.out(
      `rotated; new key id ${keyId}. The live bridge reconnects with it on its own; the old key stays valid at the relay for 5 minutes.`,
    )
    io.out(
      say({
        mac: 'Phones paired with this Mac will ask you to confirm the new key.',
        linux: 'Phones paired with this computer will ask you to confirm the new key.',
      }),
    )
    // The relay keeps the rotated key in its database, but its BRIDGE_PUBKEY variable on Railway still holds the OLD one.
    // If the volume is ever lost or restored, the relay falls back to that variable and trusts a dead key (audit D58).
    io.out('')
    io.out('Now update the relay: in Railway set BRIDGE_PUBKEY to this line, then press Deploy.')
    io.out(`BRIDGE_PUBKEY=${newPubkey}`)
    io.out(
      'Until you do, Railway still trusts the OLD key, and a restored or emptied relay volume would bring it back.',
    )
  }
  const commit = async (keyId: string, newPubkey: string) => {
    try {
      commitRotation(p)
    } catch (e) {
      // A running bridge that was refused and found bridge.key.next worked finished the switch first: bridge.key.next is gone
      // and bridge.key already is the new key. That is the switch done, so the owner still gets the BRIDGE_PUBKEY line.
      const done = await loadKeyFile(p.bridgeKey).catch(() => undefined)
      if (!existsSync(p.bridgeKeyNext) && done?.publicKeyB64 === newPubkey) return switched(keyId, newPubkey)
      // the relay has switched; a running bridge may have finished the switch on its own (it tries bridge.key.next when
      // refused), so bridge.key may already be the new key
      throw new CliError(
        say({
          mac: `the relay switched to key ${keyId}, but this Mac could not finish the switch: ${(e as Error).message}. If the bridge is running it finishes it itself; otherwise run talos-app rotate again.`,
          linux: `the relay switched to key ${keyId}, but this computer could not finish the switch: ${(e as Error).message}. If the bridge is running it finishes it itself; otherwise run talos-app rotate again.`,
        }),
      )
    }
    switched(keyId, newPubkey)
  }

  // A bridge.key.next left by an earlier try (bug hunt core #9): the relay may have switched to it although its answer never
  // arrived. It is only CHECKED, signed with itself: the relay says yes only if it is already its active key. It is never the
  // target of a new rotation: a key that sat on disk may be as exposed as the one being replaced.
  let leftover: Awaited<ReturnType<typeof loadKeyFile>>
  try {
    leftover = await loadKeyFile(p.bridgeKeyNext)
  } catch {
    leftover = undefined // damaged: a fresh key replaces it below
  }
  const current = await loadBridgeKey(p)
  if (leftover && leftover.publicKeyB64 !== current.publicKeyB64) {
    const body = {
      new_pubkey: leftover.publicKeyB64,
      sig_new: await signRotation(leftover.privateKey, leftover.publicKeyB64, nowS),
      ts: nowS,
    }
    const kept = leftover
    try {
      await certify(current, leftover.publicKeyB64) // already in the file when the earlier try wrote it: not repeated
      const res = await new RelayHttp(needRelay(env), () => kept).rotate(body)
      return await commit(res.key_id, leftover.publicKeyB64)
    } catch (e) {
      if (e instanceof CliError) throw e
      if (!(e instanceof RelayHttpError && e.status === 401))
        throw new CliError(
          `could not check the key an earlier rotation left (bridge.key.next): ${(e as Error).message}. bridge.key is unchanged; try again when the relay is reachable.`,
        )
      // 401: the relay does not trust it, so it never switched: a fresh key, as for a first try
    }
  }
  const prepared = await prepareRotation(p, nowS)
  try {
    await certify(current, prepared.newPubkey) // before the relay call: the answer right after the switch carries it
  } catch (e) {
    removeFile(p.bridgeKeyNext) // the key just made was never offered to the relay; a leftover would be checked next time
    throw e
  }
  let res: { key_id: string }
  try {
    res = await http.rotate({ new_pubkey: prepared.newPubkey, sig_new: prepared.sigNew, ts: prepared.ts })
  } catch (e) {
    throw new CliError(
      `rotation failed, bridge.key is unchanged: ${(e as Error).message}. If the relay switched without answering, the next talos-app rotate finds out and finishes it.`,
    )
  }
  await commit(res.key_id, prepared.newPubkey)
}

// ---- status / doctor ----------------------------------------------------------------------------------------------

async function cmdStatus(env: BridgeEnv, args: string[], io: CliIO, deps: CliDeps = {}) {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' } }, strict: true })
  const p = paths(env.home)
  let reachable = 'no relay URL'
  let reachableBool: boolean | null = null
  let relayVersion: string | undefined
  let relayRelease: string | undefined
  if (env.relayUrl) {
    try {
      const h = await new RelayHttp(env.relayUrl, () => {
        throw new Error('no key needed')
      }).healthz()
      reachable = h.ok ? `yes (${h.version ?? 'unknown version'})` : 'answered, but not ok'
      reachableBool = h.ok
      relayVersion = h.version
      relayRelease = typeof h.release === 'string' ? h.release : undefined
    } catch (e) {
      reachable = `no (${(e as Error).message})`
      reachableBool = false
    }
  }
  // D55: reachable is not the same as accepted. Ask once with a signed, read-only call (only when the relay answered).
  const auth = reachableBool ? await probeRelayAuth(env, io.now(), deps.bridgeAnswerMs) : undefined
  const live = bridgeLiveness(p.status, io.now(), deps.alive)
  const cr = commitReport(runningBridge(live), BRIDGE_COMMIT)
  // only a relay that answered is asked about: an unreachable one costs no request
  const rr = reachableBool
    ? await relayReleaseReport(
        feedDeps(env, io.now, deps.relay?.feedUrl),
        { release: relayRelease, version: relayVersion },
        { connected: (await import('./relay/doctor.ts')).isConnected(env.home) },
      )
    : undefined
  if (values.json) {
    // DESKTOP-SPEC 6.2: the status.json fields as the live bridge wrote them, plus what only the CLI can know.
    const base = live.state === 'none' ? { v: 1 } : live.status
    io.out(
      JSON.stringify(
        {
          ...base,
          liveness: live.state,
          relay_reachable: reachableBool,
          relay_accepts_key: auth ? auth.ok : null,
          bridge_version: BRIDGE_VERSION,
          bridge_commit: cr.commit ?? null,
          disk_commit: BRIDGE_COMMIT ?? null,
          needs_restart: cr.note !== undefined,
          relay_version: relayVersion ?? null,
          version_skew: versionSkew(cr.commit, relayVersion)?.level === 'warn',
          relay_release: rr?.json ?? { state: 'unknown' },
        },
        null,
        2,
      ),
    )
    return
  }
  const key = readPublicOrUndefined(p.bridgeKey)
  let lastConnect = 'never'
  let queue = 0
  if (existsSync(p.historyDb)) {
    const s = openHistory(p.historyDb)
    lastConnect = s.kvGet('last_connect_at') ?? 'never'
    queue = s.outboxCount()
    s.close()
  }
  io.out(`relay reachable: ${reachable}`)
  if (rr) io.out(`relay release: ${rr.text}`)
  io.out(
    say({
      mac: `relay accepts this Mac: ${auth ? (auth.ok ? 'yes' : auth.notRunning ? "unknown (Talos isn't running on this computer)" : auth.noAnswer ? 'unknown (Talos did not answer in time)' : auth.threadSession ? 'unknown (a thread session does not make this check)' : `NO. ${auth.message}`) : reachableBool === false ? 'unknown (relay not reachable)' : 'unknown'}`,
      linux: `relay accepts this computer: ${auth ? (auth.ok ? 'yes' : auth.notRunning ? "unknown (Talos isn't running on this computer)" : auth.noAnswer ? 'unknown (Talos did not answer in time)' : auth.threadSession ? 'unknown (a thread session does not make this check)' : `NO. ${auth.message}`) : reachableBool === false ? 'unknown (relay not reachable)' : 'unknown'}`,
    }),
  )
  io.out(`bridge: ${describeBridge(live).text}`)
  if ((live.state === 'live' || live.state === 'stale') && live.status.talos_channel === 'off')
    io.out(`FAIL: ${CHANNEL_OFF_TEXT}`)
  if (!runningBridge(live).running) io.out(`bridge version: ${BRIDGE_VERSION} (the code on disk; no bridge is running)`)
  else if (cr.commit && !cr.note) io.out(`bridge version: ${BRIDGE_VERSION} (running)`)
  else if (cr.commit) io.out(`bridge version: ${cr.commit} (running); this folder is now at ${BRIDGE_VERSION}`)
  else
    io.out(
      `bridge version: unknown (the running bridge started before it recorded one); this folder is at ${BRIDGE_VERSION}`,
    )
  if (cr.note) io.out(`WARNING: ${cr.note}`)
  const skew = versionSkew(cr.commit, relayVersion)
  if (skew?.level === 'warn') io.out(`WARNING: ${skew.text}`)
  io.out(`bridge key id: ${key?.keyId ?? 'none (run talos-app init)'}`)
  io.out(`last connect: ${lastConnect}`)
  io.out(`queue depth: ${queue}`)
  io.out(`TTS: ${env.ttsCmd ? 'configured' : 'not configured'}`)
}

/** Injection points for tests; the real CLI passes none. */
export type CliDeps = {
  /** `own-server`: a test's launchctl, folders and server. */
  ownServer?: Omit<import('./own-server.ts').OwnServerDeps, 'init' | 'publicKey'>
  modClaudePath?: string
  readReadiness?: typeof import('./readiness.ts').readReadiness
  processes?: () => string[]
  codexTimeoutMs?: number
  /** status and doctor: how long to wait for the bridge's answer to the relay check (default 20 s); tests shorten it. */
  bridgeAnswerMs?: number
  /** `doctor`: stands in for the real launchctl (the scheduler timer row); tests inject it. */
  launchctl?: import('./schedules/restart-tick.ts').ToolRun
  /** `share shortcut`: the OS (default `process.platform`) and the signer (default `shortcuts sign`); tests inject both. */
  platform?: NodeJS.Platform
  sign?: (input: string, output: string) => Promise<{ ok: true } | { ok: false; error: string }>
  /** The caller is the bridge itself, in process (an owner-approved card): the thread-session fence does not apply to it. */
  bridgeCaller?: boolean
  /** `peer ...`: run with the agent profile (no secret printed or read) even though the owner's own tap started it (card-cli.ts). */
  peerAgentProfile?: boolean
  /** `peer ...`: the key store (default this machine's); tests inject one. */
  peer?: import('./peer/cli.ts').PeerCliDeps
  /** `slack ...`: the call to the bridge (default `callBridge`); tests inject it. */
  slack?: import('./slack-cli.ts').SlackCliDeps
  /** `relay ...`: the key store (default this machine's); tests inject one. */
  relay?: import('./relay/cli.ts').RelayCliDeps
  /** `join`: the HTTP call (default `fetch`); tests inject it. */
  join?: {
    fetch?: typeof fetch
    readStdin?: () => Promise<string>
    stdin?: NodeJS.ReadableStream
    stdinTimeoutMs?: number
  }
  /** `facts`: the clock, the relay, the key store, `gh` and so on; tests inject them. */
  facts?: import('./facts.ts').FactsDeps
  /** `apps ...` (MCP apps): the status source, Keychain, connector and so on; tests inject all of them. */
  apps?: import('./apps/cli.ts').AppsCliDeps
  /** `update`: the checkout to update (default: the one this CLI runs from) and how to run a command there; tests inject both. */
  update?: { repoDir?: string; run?: (cmd: string[], cwd: string) => { code: number; out: string } }
  /** `rollback`: the checkout and the command runner (default this checkout, real git and pnpm); tests inject both. */
  rollback?: { repoDir?: string; run?: (cmd: string[], cwd: string) => { code: number; out: string } }
  /** `start`: runs the command and resolves with its exit code (default Bun.spawn with the terminal attached). */
  spawn?: (cmd: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<number>
  /** `start`: a test seam, run between the sandbox's first check and its re-check right before the spawn. */
  beforeSandboxRecheck?: () => void
  /** `start`: where `claude` is (default Bun.which). */
  which?: (name: string) => string | null | undefined
  /** `logs --follow`: stop when this returns true (default never; Ctrl-C ends it). */
  followUntil?: () => boolean
  /** `status`, `doctor`, `enroll`: whether a pid is alive (default signal 0). */
  alive?: (pid: number) => boolean
  /** `digest`, `post`, `inbox*`: the folder to look in for a `.talos-lead` marker (default `process.cwd()`). */
  cwd?: string
}

async function cmdDoctor(env: BridgeEnv, args: string[], io: CliIO, deps: CliDeps, raw: NodeJS.ProcessEnv) {
  const { values } = parseArgs({
    args,
    options: {
      'agent-dir': { type: 'string' },
      'claude-dir': { type: 'string' },
      deep: { type: 'boolean' },
      json: { type: 'boolean' },
      'key-details': { type: 'boolean' },
      'no-kit': { type: 'boolean' },
      'fix-mcp': { type: 'boolean' },
    },
    strict: true,
  })
  const { runDoctorChecks } = await import('./doctor-checks.ts')
  const { checks, key } = await runDoctorChecks(
    env,
    {
      ...(values['agent-dir'] ? { agentDir: values['agent-dir'] } : {}),
      ...(values['claude-dir'] ? { claudeDir: values['claude-dir'] } : {}),
      ...(values.deep ? { deep: true } : {}),
      ...(values['no-kit'] ? { noKit: true } : {}),
      ...(values['fix-mcp'] ? { fixMcp: true } : {}),
    },
    io,
    deps,
    raw,
  )
  // --json (for a program): the rows only, one JSON line, exit 0 whatever they say (the levels carry it).
  // No key line: the tray copies the relay key from root's own record, never from talos's output.
  if (values.json) {
    io.out(JSON.stringify({ checks: checks.map((c) => ({ level: c.level, name: c.name, detail: c.detail })) }))
    return
  }
  for (const c of checks) io.out(`${c.level.padEnd(4)}  ${c.name}: ${c.detail}`)
  // The line the server needs when it turns this Mac's key away (the app's "key refused" banner points here).
  if (key && values['key-details']) {
    io.out('Send this to whoever runs your server: update the server setting below and deploy again.')
    io.out(`BRIDGE_PUBKEY=${key.publicKeyB64}`)
    io.out('If you have run `talos-app rotate`, also set BRIDGE_PUBKEY_FORCE=1 for that one deploy, then remove it.')
    io.out('Phones paired before going back to an older key have to pair again.')
  }
  if (checks.some((c) => c.level === 'FAIL')) throw new CliError('doctor found problems')
}

// ---- start (D54) ------------------------------------------------------------------------------------------------

async function cmdStart(
  args: string[],
  io: CliIO,
  deps: CliDeps,
  home: string,
  userHome: string = homedir(),
): Promise<number> {
  const dd = args.indexOf('--')
  const own = dd < 0 ? args : args.slice(0, dd)
  const claudeFlags = dd < 0 ? [] : args.slice(dd + 1)
  const { values } = parseArgs({
    args: own,
    options: {
      'agent-dir': { type: 'string' },
      'dry-run': { type: 'boolean' },
      'no-kit': { type: 'boolean' },
      'even-with-app': { type: 'boolean' },
    },
    strict: true,
  })
  const agentDir = resolve(values['agent-dir'] ?? process.cwd())
  const usage =
    'usage: talos-app start [--agent-dir <dir>] [--no-kit] [--even-with-app] [--dry-run] [-- <your claude flags>]'
  if (!existsSync(agentDir)) throw new CliError(`agent folder does not exist: ${agentDir}\n${usage}`)
  // the Mac app runs the agent in this folder: a second start takes over the shared bridge.pid and stops the app's bridge
  // (--even-with-app, or TALOS_EVEN_WITH_APP=1 from start-talos.sh, starts anyway)
  const appRuns =
    values['even-with-app'] || process.env.TALOS_EVEN_WITH_APP ? undefined : await appManagedMessage(agentDir, userHome)
  if (appRuns) throw new CliError(appRuns)
  // Only the bridge in the folder (its own install.sh ran, the root one never did): the agent would start with none of Talos.
  // --no-kit says that is the point: a plain Claude Code folder, connected to the app (SETUP.md step 3). Once said (or once
  // adopt connected it) the bridge home remembers it, so doctor warns instead of failing and the flag is not needed again.
  const kit = hasTalosKit(agentDir)
  const ownFolder = !kit && isOwnFourNames(agentDir) // connected before it counted as plain: it must still start
  if (!kit && !ownFolder && !values['no-kit'] && !isPlainFolder(home, agentDir))
    throw new CliError(noKitMessage(agentDir))
  if (!readMcpEntry(agentDir))
    throw new CliError(
      `no talos-app server in ${join(agentDir, '.mcp.json')}. Fix it with: talos-app repair-agent-folder ${agentDir} --yes`,
    )
  if (!kit && (ownFolder || values['no-kit']) && !values['dry-run']) {
    // bookkeeping only: a home it cannot write to never stops the start (the next one just tries again, or needs --no-kit again)
    try {
      recordPlainFolder(home, agentDir)
    } catch (e) {
      io.err(`talos-app: could not remember ${agentDir} as a plain folder (${(e as Error).message}); starting anyway`)
    }
  }
  const claude = (deps.which ?? ((n: string) => Bun.which(n)))('claude')
  if (!claude && !values['dry-run'])
    throw new CliError(
      '`claude` is not on your PATH. Install Claude Code (https://claude.com/claude-code), then run this again.',
    )
  const flags = claudeFlags.includes('server:talos-app')
    ? claudeFlags
    : [...claudeFlags, '--dangerously-load-development-channels', 'server:talos-app']
  // Guards exist only if the owner ran `talos-app install-guards`; then every start carries them.
  const guarded = withGuardsSettings(flags, home, agentDir)
  if (guarded.refusal) throw new CliError(`talos-app start: ${guarded.refusal}`)
  if (guarded.warning) io.err(guarded.warning)
  const withGuards = guarded.flags
  const cmd = [claude ?? 'claude', ...withGuards]
  const childEnv = { TALOS_APP_BRIDGE: '1', MCP_PROTOCOL_NEGOTIATION: 'legacy' }
  io.out(`in ${agentDir}: TALOS_APP_BRIDGE=1 MCP_PROTOCOL_NEGOTIATION=legacy ${cmd.join(' ')}`)
  if (values['dry-run']) return 0
  // the extra lock's check once more, as the last step before the process starts (deps.beforeSandboxRecheck: a test's seam)
  deps.beforeSandboxRecheck?.()
  const late = guarded.recheck?.() ?? null
  if (late) throw new CliError(`talos-app start: ${late}`)
  const spawn =
    deps.spawn ??
    (async (c, o) => {
      const proc = Bun.spawn(c, {
        cwd: o.cwd,
        env: launchEnv(process.env, o.env),
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      })
      return await proc.exited
    })
  return await spawn(cmd, { cwd: agentDir, env: childEnv })
}

// ---- logs / report (D62) -----------------------------------------------------------------------------------------

export { formatLogLine }

function parseCount(v: string | undefined, dflt: number, name: string): number {
  if (v === undefined) return dflt
  // digits only: Number() also reads 0x10, 1e1 and " 7 "
  if (!/^[0-9]+$/.test(v)) throw new CliError(`${name} needs a whole number from 1 to 5000`)
  const n = Number(v)
  if (!Number.isInteger(n) || n < 1 || n > 5000) throw new CliError(`${name} needs a whole number from 1 to 5000`)
  return n
}

/**
 * The bridge's log. Run from a thread session (a lead, Pantheon 2026-11-15) it shows only the lines that name that thread
 * (`thread` or `thread_id`); a session whose thread can't be told is refused.
 */
async function cmdLogs(env: BridgeEnv, args: string[], io: CliIO, deps: CliDeps, own: string | undefined | null) {
  const { values } = parseArgs({
    args,
    options: { lines: { type: 'string', short: 'n' }, follow: { type: 'boolean', short: 'f' } },
    strict: true,
  })
  const file = paths(env.home).log
  if (!existsSync(file))
    throw new CliError(`no log yet at ${file}. The bridge creates it when it starts (talos-app start).`)
  const n = parseCount(values.lines, 50, '-n')
  if (own === undefined)
    throw new CliError("this thread session's thread can't be told, so no log lines are shown. Ask the owner.")
  const mine = (l: string) => {
    if (own === null) return true
    try {
      const o = JSON.parse(l) as { thread?: unknown; thread_id?: unknown }
      return o.thread === own || o.thread_id === own
    } catch {
      return false
    }
  }
  const show = (l: string) => {
    if (mine(l)) io.out(redact(formatLogLine(l), { userHome: homedir(), appHome: env.home }))
  }
  for (const l of own === null ? tailLines(file, n) : tailLines(file, Number.MAX_SAFE_INTEGER).filter(mine).slice(-n))
    show(l)
  if (!values.follow) return
  const first = statSync(file)
  let offset = first.size
  let ino = first.ino
  let partial = ''
  while (!deps.followUntil?.()) {
    await io.sleep(1000)
    let size = 0
    try {
      const st = statSync(file)
      size = st.size
      // rotated: the new file starts over, even when it has already grown as large as the old one
      if (st.ino !== ino || size < offset) {
        ino = st.ino
        offset = 0
        partial = ''
      }
    } catch {
      continue
    }
    if (size === offset) continue
    const chunk = await Bun.file(file).slice(offset, size).text()
    offset = size
    const parts = (partial + chunk).split('\n')
    partial = parts.pop() ?? ''
    for (const l of parts) if (l !== '') show(l)
  }
}

async function cmdReport(env: BridgeEnv, args: string[], io: CliIO, deps: CliDeps, raw: NodeJS.ProcessEnv) {
  const { values } = parseArgs({
    args,
    options: {
      'agent-dir': { type: 'string' },
      'claude-dir': { type: 'string' },
      lines: { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  })
  const n = parseCount(values.lines, 100, '--lines')
  if (values.out && existsSync(values.out) && statSync(values.out).isDirectory())
    throw new CliError(
      `--out ${resolve(values.out)} is a folder; give a file path, for example ${join(resolve(values.out), 'talos-report.txt')}`,
    )
  const buf: string[] = []
  const cap: CliIO = { ...io, out: (l) => buf.push(l), err: (l) => buf.push(l) }
  buf.push(
    `talos-app report: talos-app ${BRIDGE_VERSION}, bun ${Bun.version}, ${process.platform} ${process.arch}, ${new Date(io.now()).toISOString()}`,
  )
  buf.push('', '== doctor ==')
  const doctorArgs = [
    ...(values['agent-dir'] ? ['--agent-dir', values['agent-dir']] : []),
    ...(values['claude-dir'] ? ['--claude-dir', values['claude-dir']] : []),
  ]
  try {
    await cmdDoctor(env, doctorArgs, cap, deps, raw)
  } catch (e) {
    buf.push(`(doctor stopped: ${(e as Error).message})`)
  }
  buf.push('', '== status --json ==')
  try {
    await cmdStatus(env, ['--json'], cap, deps)
  } catch (e) {
    buf.push(`(status stopped: ${(e as Error).message})`)
  }
  buf.push('', `== bridge.log (last ${n} lines) ==`)
  const logFile = paths(env.home).log
  if (existsSync(logFile)) for (const l of tailLines(logFile, n)) buf.push(formatLogLine(l))
  else buf.push('(no log file)')
  const text = `${redact(buf.join('\n'), { userHome: homedir(), appHome: env.home })}\n`
  if (values.out) {
    writeFileAtomic(resolve(values.out), text, 0o600)
    io.out(`wrote ${resolve(values.out)}`)
  } else io.out(text.trimEnd())
  io.out('Keys, tokens, setup codes and your home folder are removed. Read it once before you share it.')
}

// ---- post / digest / install-mcp -------------------------------------------------------------------------------------

async function cmdPost(env: BridgeEnv, args: string[], io: CliIO) {
  const [thread, ...rest] = args
  const text = rest.join(' ')
  if (!thread || !text) throw new CliError('usage: talos-app post <thread> <text>')
  const bridge = await Bridge.create({ env, headless: true, keyless: true }) // the live bridge sends and signs
  try {
    const res = await bridge.callTool('reply', { thread_id: thread, text })
    io.out(res.content[0]?.text ?? '')
    if (res.isError) throw new CliError('post failed')
  } finally {
    await bridge.stop()
  }
}

async function cmdDigest(env: BridgeEnv, args: string[], io: CliIO) {
  const { values } = parseArgs({ args, options: { since: { type: 'string' } }, strict: true })
  const body = await (await httpFor(env)).getDigest(values.since)
  const parsed = HookDigestFrame.safeParse(body)
  if (!parsed.success) throw new CliError('the relay sent a digest that does not match the protocol')
  const cfg = parseConfig(readJsonFile(paths(env.home).configJson))
  const name = cfg.ok ? (cfg.config.threads.find((t) => t.id === 'inbox')?.name ?? 'Inbox') : 'Inbox'
  // external data: always printed inside the untrusted wrapper
  io.out(
    hookDigestNotification({
      thread: { id: 'inbox', name },
      frame: parsed.data as Extract<Frame, { type: 'hook.digest' }>,
    }).content,
  )
}

function cmdInstallMcp(env: BridgeEnv, args: string[], io: CliIO) {
  const { values } = parseArgs({
    args,
    options: { 'agent-dir': { type: 'string' }, 'dry-run': { type: 'boolean' } },
    strict: true,
  })
  if (!values['agent-dir']) throw new CliError('usage: talos-app install-mcp --agent-dir <dir> [--dry-run]')
  const agentDir = resolve(values['agent-dir'])
  const r = installMcp(
    agentDir,
    mcpEntry(BRIDGE_DIR, env.home, agentDir),
    Boolean(values['dry-run']),
    mcpProtectedRoots(env.home),
  )
  const where = r.target === r.path ? r.path : `${r.target} (through the link ${r.path})`
  io.out(`${r.changed ? (values['dry-run'] ? 'would write' : 'wrote') : 'already up to date:'} ${where}`)
  if (r.droppedEnv.length)
    io.out(
      `dropped env key${r.droppedEnv.length > 1 ? 's' : ''} ${r.droppedEnv.join(', ')}: the value is not a string (every string-valued key was kept)`,
    )
  if (values['dry-run']) io.out(JSON.stringify(r.config, null, 2))
}

async function cmdInstallAskRules(env: BridgeEnv, args: string[], io: CliIO) {
  const { values } = parseArgs({
    args,
    options: {
      'agent-dir': { type: 'string' },
      scope: { type: 'string' },
      'claude-dir': { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
    strict: true,
  })
  const usage = 'usage: talos-app install-ask-rules --agent-dir <dir> [--scope project|user] [--dry-run]'
  if (!values['agent-dir']) throw new CliError(usage)
  const scope = values.scope ?? 'project'
  if (scope !== 'project' && scope !== 'user') throw new CliError(usage)
  const path = settingsPath(
    scope,
    resolve(values['agent-dir']),
    values['claude-dir'] ? resolve(values['claude-dir']) : undefined,
  )
  // the project scope's file is in the agent's own folder, where the agent can make links: one into the Claude config folder
  // or the Talos home is refused (the user scope is the owner's own file)
  const claudeDir = values['claude-dir']
    ? resolve(values['claude-dir'])
    : (process.env.CLAUDE_CONFIG_DIR ?? join(homeFor('Claude folder'), '.claude'))
  const guard =
    scope === 'project'
      ? {
          root: resolve(values['agent-dir']),
          // the ones this shell names, and the defaults: the bridge may run with another TALOS_APP_HOME or CLAUDE_CONFIG_DIR
          protectedRoots: [...new Set([claudeDir, join(homedir(), '.claude'), env.home, defaultHome()])],
        }
      : { root: claudeDir }
  let plan: ReturnType<typeof planAskRules>
  try {
    plan = planAskRules(path, undefined, guard)
  } catch (e) {
    if (e instanceof AskRulesError) throw new CliError(e.message)
    throw e
  }
  for (const l of describePlan(plan)) io.out(l)
  io.out(
    'Ask rules still prompt when Claude Code runs with bypass permissions. They catch the common forms, not every spelling; edit the file afterward to fit your work.',
  )
  for (const l of headlessWarning([...plan.present, ...plan.added])) io.out(l)
  if (values['dry-run']) return io.out('dry run: nothing was written')
  if (plan.added.length === 0) return io.out('already up to date')
  const answer = await io.prompt(
    `Write ${plan.added.length} rule${plan.added.length === 1 ? '' : 's'} to ${plan.target === plan.path ? plan.path : `${plan.target} (through the link ${plan.path})`}? [y/N] `,
  )
  if (!yes(answer)) return io.out('Not written.')
  try {
    writePlan(plan, guard)
  } catch (e) {
    if (e instanceof AskRulesError) throw new CliError(e.message)
    throw e
  }
  io.out(`wrote ${plan.target === plan.path ? plan.path : `${plan.target} (through the link ${plan.path})`}`)
}

// ---- subagent tee (docs/SUBAGENTS.md 5.2) ------------------------------------------------------------------------

async function cmdInstallSubagentTee(env: BridgeEnv, args: string[], io: CliIO) {
  const { values } = parseArgs({
    args,
    options: {
      'agent-dir': { type: 'string' },
      scope: { type: 'string' },
      'claude-dir': { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
    strict: true,
  })
  const usage = 'usage: talos-app install-subagent-tee --agent-dir <dir> [--scope project|user] [--dry-run]'
  if (!values['agent-dir']) throw new CliError(usage)
  const scope = values.scope ?? 'project'
  if (scope !== 'project' && scope !== 'user') throw new CliError(usage)
  const path = settingsPath(
    scope,
    resolve(values['agent-dir']),
    values['claude-dir'] ? resolve(values['claude-dir']) : undefined,
  )
  let plan: TeePlan
  try {
    plan = planSubagentTee(path, teeCommand(env.home))
  } catch (e) {
    if (e instanceof TeeInstallError) throw new CliError(e.message)
    throw e
  }
  for (const l of describeTeePlan(plan)) io.out(l)
  io.out(
    'The tee keeps the CLI subagent rows (label, tokens, start, model) in $TALOS_APP_HOME/state/agents-tee/<session>.json for the Talos mod. It runs only while subagent rows are on screen in the terminal.',
  )
  if (values['dry-run']) return io.out('dry run: nothing was written')
  if (!plan.after) return io.out('already up to date')
  const answer = await io.prompt(`Write subagentStatusLine to ${plan.path}? [y/N] `)
  if (!yes(answer)) return io.out('Not written.')
  try {
    writeTeePlan(plan)
  } catch (e) {
    if (e instanceof TeeInstallError) throw new CliError(e.message)
    throw e
  }
  io.out(`wrote ${plan.path}; restart Claude Code to pick it up`)
}

// ---- codex -----------------------------------------------------------------------------------------------------

async function cmdCodex(env: BridgeEnv, args: string[], io: CliIO, deps: CliDeps) {
  const [sub, ...rest] = args
  if (sub === 'check') {
    const c = await checkCodex()
    if (!c.ok) throw new CliError(c.message)
    return io.out(`codex ready (${c.version})`)
  }
  if (sub !== 'run') throw new CliError(CODEX_USAGE)
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      thread: { type: 'string' },
      dir: { type: 'string' },
      sandbox: { type: 'string' },
      image: { type: 'string', multiple: true },
    },
    allowPositionals: true,
    strict: true,
  })
  const prompt = positionals.join(' ')
  if (!values.thread || !prompt) throw new CliError(CODEX_USAGE)
  const sandbox = values.sandbox ?? 'read-only'
  if (sandbox !== 'read-only' && sandbox !== 'workspace-write')
    throw new CliError('--sandbox must be read-only or workspace-write')
  for (const p of [values.dir, ...(values.image ?? [])])
    if (p !== undefined && !p.startsWith('/')) throw new CliError('--dir and --image need absolute paths')
  const bridge = await Bridge.create({ env, headless: true, keyless: true }) // the live bridge sends and signs
  try {
    const summary = await runCodex(
      {
        thread: values.thread,
        ...(values.dir ? { dir: values.dir } : {}),
        sandbox,
        images: values.image ?? [],
        prompt,
      },
      {
        call: async (tool, a) => {
          const r = await bridge.callTool(tool, a)
          return { text: r.content[0]?.text ?? '', isError: Boolean(r.isError) }
        },
        now: io.now,
        ...(deps.codexTimeoutMs ? { timeoutMs: deps.codexTimeoutMs } : {}),
      },
    )
    io.out(JSON.stringify(summary))
    if (!summary.ok) throw new CliError(summary.error ?? 'codex failed')
  } finally {
    await bridge.stop()
  }
}

// ---- entry ---------------------------------------------------------------------------------------------------------

// ---- update -------------------------------------------------------------------------------------------------------

// for folders only: a file's real path goes through realFileSync (real-file.ts), as realpath can name a hard-linked file by another of its names
/** A symlinked folder (/var -> /private/var) must compare equal to the path git prints. */
function realpathOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/**
 * `talos-app update`: fast-forward this checkout and reinstall its packages, then say what is still left. It never restarts
 * the agent (a restart drops the live conversation) and never touches Railway, the Mac app or the phone.
 */
/** The kit's release updater by its path, where plugin-release.py puts releases: no installer puts a `talos` command on PATH. */
function kitUpdater(e: Record<string, string | undefined> = process.env): string {
  const vendor =
    e.TALOS_KIT_HOME ||
    join(e.TALOS_VENDOR_DIR || join(e.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'talos'), 'kit')
  return join(resolve(vendor), 'current', 'talos-kit', 'bin', 'talos-update')
}

/**
 * Leaves `auto-update/check-now.json` for the running Mac app, which answers it with one check for a new version (the Mac app's
 * CheckNowRequest.swift reads exactly this shape; a file that is stale or any other shape is ignored there). Written whole, then moved
 * into place, 0600. One line says how it went; a failure is said, never skipped.
 */
function askMacAppToCheck(appHome: string): string {
  const dir = join(appHome, 'auto-update')
  const file = join(dir, 'check-now.json')
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ v: 1, action: 'check', ts: new Date().toISOString() })}\n`, {
      mode: 0o600,
    })
    renameSync(`${file}.tmp`, file)
    return 'asked the Mac app to check for a new version (open its Talos menu, Check for Updates, to see the answer)'
  } catch (e) {
    return `could not ask the Mac app to check for a new version (${(e as Error).message}); open its Talos menu and choose Check for Updates`
  }
}

/**
 * `talos-app update` on a checkout set up from a release's source tarball: nothing here can move it (no git; the app swaps the
 * whole folder for the next release's checked tarball), so on a Mac it asks the app to check now. The request carries no
 * release, no address and no path: the app fetches and verifies the signed manifest itself, so a forged request can at most
 * make it look early.
 */
function askAppForUpdate(stamp: SourceStamp, home: string, io: CliIO): void {
  const sha = stamp.gitSha.slice(0, 7)
  io.out(
    `This Talos was set up from ${stampName(stamp)} (commit ${sha}), not from a git clone, so the Talos app updates it.`,
  )
  if (ownerHost() !== 'mac') {
    io.out('Update it the way it was installed: set it up again from the newer release.')
    return
  }
  io.out(askMacAppToCheck(home))
  io.out(
    'If there is one, the app downloads and checks it, waits for a quiet moment, then updates the code and restarts Talos. Automatic updates must be on in the app; its update line says what it found.',
  )
}

/**
 * One `talos-app update` at a time on a live clone: a folder in the git dir (mkdir is atomic) holding the owner's pid. There is no
 * shared lock helper in the bridge for a git dir (the config lock in supervisor/folder-trust.ts is Claude Code's own), so this is a
 * small one: a dead holder's folder is taken over, a living holder's is refused, a folder with no readable pid is refused too.
 */
export function takeUpdateLock(gitDir: string, write: typeof writeFileSync = writeFileSync): () => void {
  const dir = join(gitDir, 'talos-update.lock')
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dir)
      try {
        write(join(dir, 'pid'), `${process.pid}\n`)
      } catch (w) {
        rmSync(dir, { recursive: true, force: true }) // a folder with no pid would block every later update
        throw w
      }
      return () => rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      let holder = Number.NaN
      try {
        holder = Number(readFileSync(join(dir, 'pid'), 'utf8').trim())
      } catch {}
      let alive = !(holder > 0)
      if (holder > 0) {
        try {
          process.kill(holder, 0)
          alive = true
        } catch (k) {
          alive = (k as NodeJS.ErrnoException).code === 'EPERM'
        }
      }
      if (alive) {
        throw new CliError(
          `another talos-app update is running in this clone (${dir}), so nothing was changed. Wait for it, then run this again. If none is running, remove that folder.`,
        )
      }
      rmSync(dir, { recursive: true, force: true }) // its holder is gone
    }
  }
  throw new CliError(`could not take the update lock ${dir}, so nothing was changed. Run this again.`)
}

async function cmdUpdate(
  args: string[],
  io: CliIO,
  deps: CliDeps,
  procEnv: Record<string, string | undefined> = process.env,
  appHome?: string,
) {
  parseArgs({ args, options: {}, strict: true })
  const repo = deps.update?.repoDir ?? REPO_DIR
  const run = deps.update?.run ?? runCommand
  const git = updaterGit(run, repo) // hardened: no fsmonitor, no hook, a clean environment (updater-git.ts)
  // Set up from a release's source tarball (no .git; git is not run): the Talos app updates it from the next release's tarball,
  // so ask it to look.
  const stamp = releaseCheckout(repo)
  if (stamp) return askAppForUpdate(stamp, loadEnv(procEnv).home, io)
  const problem = checkoutProblemVia(run, repo)
  if (problem && problem !== NO_GIT) {
    throw new CliError(
      `${repo} is not a plain git clone (${problem}), so it was left alone: git would read files in it that an agent could have written. Use a fresh clone, or ask whoever set it up.`,
    )
  }
  const top = git('rev-parse', '--show-toplevel')
  if (
    top.code !== 0 ||
    !existsSync(join(repo, 'apps', 'bridge', 'package.json')) ||
    realpathOr(top.out) !== realpathOr(repo)
  ) {
    throw new CliError(
      `this talos-app is not running from its own git checkout (${repo}), so it cannot update itself. Update the folder you cloned it from.`,
    )
  }
  // The owner's live bridge clone (scripts/live-checkout.sh mark): detached at the deployed commit, guarded by .githooks/live-guard.sh,
  // which puts HEAD back on the marker after any checkout or merge. It has no branch to pull, and a move the marker does not follow is
  // undone, so it is deployed the way live-checkout.sh deploy does it: fetch, check out origin/main's tip detached, move the marker.
  const liveMarker = join(repo, '.git', 'talos-live')
  const isLive = existsSync(liveMarker) && statSync(join(repo, '.git')).isDirectory()
  const branch = isLive ? { code: 0, out: '' } : git('symbolic-ref', '--quiet', '--short', 'HEAD')
  if (!isLive && (branch.code !== 0 || !branch.out)) {
    throw new CliError(
      `${repo} is on a detached HEAD (a worktree or a checked-out commit), so there is no branch to pull. Check out a branch first (git switch main), then run this again.`,
    )
  }
  const unlock = isLive ? takeUpdateLock(join(repo, '.git')) : () => {}
  try {
    const dirty = git('status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all')
    if (dirty.code !== 0) throw new CliError(`could not read the state of ${repo}: ${dirty.out}`)
    if (dirty.out) {
      throw new CliError(
        `${repo} has changes that are not committed, so it was left alone. Commit or stash them (git stash), then run this again.`,
      )
    }
    if (!isLive) {
      const upstream = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')
      if (upstream.code !== 0) {
        throw new CliError(
          `the branch ${branch.out} does not follow a remote branch, so there is nothing to pull from.`,
        )
      }
      // commits of its own are not pulled onto (the signed updater refuses them the same way: auto-update-apply.sh, local-commits)
      const ahead = git('rev-list', '--count', '@{u}..HEAD')
      if (ahead.code !== 0 || !/^\d+$/.test(ahead.out)) {
        throw new CliError(`could not tell whether ${repo} has commits of its own: ${ahead.out}`)
      }
      if (Number(ahead.out) > 0) {
        throw new CliError(
          `${repo} has commits that are not on its remote branch (${ahead.out} ahead of ${upstream.out}), so nothing was pulled. Move them to a branch of their own (git branch my-work), put this branch back on the remote one (git reset --hard ${upstream.out}), then run this again.`,
        )
      }
    }
    const version = () =>
      resolveVersion(repo, {
        run: (c, a, cwd, env) => {
          const r = run([c, ...a], cwd, env ? { env } : undefined)
          return r.code === 0 ? r.out.trim() || undefined : undefined
        },
      })
    let before: ReturnType<typeof version>
    if (isLive) {
      const head = git('rev-parse', 'HEAD')
      // the one branch asked for, spelled out: `fetch origin` follows the clone's own refspec, which may name another branch or none
      const fetch = git('fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main')
      if (fetch.code !== 0) {
        throw new CliError(`git fetch failed, nothing was changed: ${fetch.out.split('\n').slice(-3).join(' ')}`)
      }
      const tip = git('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}')
      if (head.code !== 0 || tip.code !== 0) {
        throw new CliError(`could not read ${repo}'s current commit or origin/main: ${(head.code ? head : tip).out}`)
      }
      if (git('merge-base', '--is-ancestor', head.out, tip.out).code !== 0) {
        throw new CliError(
          `${repo} has commits that are not on origin/main, so nothing was moved. Put it back on a commit of origin/main with scripts/live-checkout.sh deploy <sha>, then run this again.`,
        )
      }
      before = version()
      if (head.out !== tip.out) {
        // the lock above keeps out another update; this look catches anything else that moved HEAD since it was read
        const again = git('rev-parse', 'HEAD')
        if (again.code !== 0 || again.out !== head.out) {
          throw new CliError(
            `${repo} moved to another commit while this was running, so nothing was changed. Run this again.`,
          )
        }
        // like rollback: --no-overwrite-ignore refuses, before changing anything, when a file of the owner's (ignored by git) sits where the new version has a tracked one
        const co = git('checkout', '-q', '--no-overwrite-ignore', '--detach', tip.out)
        if (co.code !== 0) {
          const inWay = co.out
            .split('\n')
            .filter((l) => l.startsWith('\t'))
            .map((l) => l.trim())
          throw new CliError(
            inWay.length
              ? `the new version tracks ${inWay.slice(0, 3).join(', ')}${inWay.length > 3 ? ` and ${inWay.length - 3} more` : ''}, where you have a file or folder of your own (git ignores it, or it is not tracked here). Moving would overwrite it. Move it aside, then run this again. Nothing was changed.`
              : `git checkout failed, nothing was changed: ${co.out.split('\n').slice(-3).join(' ')}`,
          )
        }
        // git can exit 0 with some files not written: look before the marker moves or anything is installed
        const now = git('rev-parse', 'HEAD')
        const left = git('status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all')
        if (now.out !== tip.out || left.code !== 0 || left.out) {
          throw new CliError(
            `git did not finish the switch (HEAD is at ${now.out.slice(0, 7)}${left.out ? ', with files that differ' : ''}), so the live marker was not moved and nothing was installed. Fix what stopped git (often a folder's permissions), run git stash in ${repo} (it puts the half-written files aside), then run talos-app update again.`,
          )
        }
      }
      // Always written, also when HEAD is already the tip: a run that stopped between the checkout and this repairs it here. Temp file
      // and rename, so a link at the marker's name is replaced, never written through. After the verified checkout and before the
      // install, as live-checkout.sh does: a failed install must not leave the old mark.
      try {
        writeFileAtomic(liveMarker, `${tip.out}\n`)
      } catch (e) {
        throw new CliError(
          `the code is now at ${tip.out.slice(0, 7)}, but the live marker (${liveMarker}) could not be written (${(e as Error).message}), so the guard can put the old code back on the next checkout, and nothing was installed. Fix that, run ${cloneInstallWords(join(repo, 'apps', 'bridge'))} in ${repo}, then run talos-app update again before starting Talos.`,
        )
      }
    } else {
      before = version()
      const pull = git('pull', '--ff-only')
      if (pull.code !== 0) {
        throw new CliError(
          `git pull --ff-only failed, nothing was changed: ${pull.out.split('\n').slice(-3).join(' ')}\nIf your branch has commits of its own, merge or rebase by hand.`,
        )
      }
    }
    const after = version()
    const moved = before.commit !== after.commit
    // Always install: a first run can pull and then fail at pnpm, and the commit has not moved on the second run (or after a hand
    // `git pull`). pnpm with a frozen lockfile and nothing to do is quick, and it is the only thing that proves node_modules matches.
    const installArgv = cloneInstallArgv(join(repo, 'apps', 'bridge'))
    const install = run(installArgv, repo)
    if (install.code !== 0) {
      throw new CliError(
        `the code is now at ${after.version}, but its packages are not installed: ${installArgv.join(' ')} failed (${install.code === 127 ? 'pnpm is not installed: run corepack enable' : install.out.split('\n').slice(-3).join(' ')}). Fix that and run ${installArgv.join(' ')} in ${repo}, then run talos-app update again before starting Talos (update may not start until the packages are in).`,
      )
    }
    // The pulled code's own Bun check, run by this Bun (the one the agent's bridge runs on): a newer floor arrives with the code.
    const floorCheck = join(repo, 'apps', 'bridge', 'src', 'bun-floor.ts')
    if (existsSync(floorCheck)) {
      const bun = run([process.execPath, '--no-env-file', floorCheck], repo)
      if (bun.code !== 0) {
        throw new CliError(
          bun.out.includes('is older than')
            ? `the code is now at ${after.version}, but this Bun is too old to run it. Do not restart the agent yet.\n${bun.out}`
            : `the code is now at ${after.version}, but its Bun check failed (${bun.out}). Run talos-app doctor before restarting the agent.`,
        )
      }
    }
    io.out(
      moved
        ? `updated: ${before.version} -> ${after.version}`
        : `already up to date: ${after.version} (packages checked)`,
    )
    if (appHome && ownerHost() === 'mac') io.out(askMacAppToCheck(appHome))
    io.out('')
    io.out('What is left (this command changed the code on disk only; nothing was restarted):')
    io.out(
      "  0. Sync your fork first, if you have not: the relay builds from your fork, and this command pulls the branch your clone follows. git fetch upstream, git switch main, git merge --ff-only upstream/main, git push origin main (or GitHub's Sync fork button, then git pull --ff-only), then run this again.",
    )
    io.out(
      '  1. Restart the agent. A bridge that was already running keeps its old code in memory until the agent restarts. Stop it, then run talos-app start --agent-dir <dir> again. talos-app never restarts the agent for you: that would end the live conversation.',
    )
    io.out(
      say({
        mac: '  2. The relay deploys from Railway, not from this Mac. Check Railway after you push or merge, then run talos-app doctor.',
        linux:
          '  2. The relay deploys from Railway, not from this computer. Check Railway after you push or merge, then run talos-app doctor.',
      }),
    )
    // the Mac app is a Mac's; elsewhere the supervisor runs the bridge's code, so it is what restarts for it
    if (ownerHost() === 'mac')
      io.out(
        `  3. Mac app: run ${join(repo, 'apps', 'desktop', 'scripts', 'build-app.sh')}, then ${join(repo, 'apps', 'desktop', 'scripts', 'install.sh')} (it copies the new app to ~/Applications and opens it). build-app.sh alone leaves the old app in place.`,
      )
    else
      io.out(
        '  3. The supervisor: restart it so it runs the new code: systemctl --user restart talos-supervisor (the thread sessions keep running).',
      )
    io.out(
      `  4. Agent folder (the kit): not changed by this command. An agent on the plugin layout (every new install) updates with ${kitUpdater(procEnv)} update --agent <your agent folder> --dry-run, then the same without --dry-run (the talos update of docs/SETUP.md; the first time, a release signing key is trusted once with talos-update trust-key <public-key-file>): it checks the release's signature, swaps it, runs the migrations and rolls back by itself if the agent does not load it. An older agent (hooks/ is a folder, not a link) uses ${join(repo, 'kit', 'scripts', 'upgrade.sh')} --into <your agent folder> --dry-run, then again without --dry-run; it backs the folder up first and never touches your memory or wiki.`,
    )
    io.out(
      '  5. iPhone: the web app (the Home Screen icon) picks up web changes on its next launch. A native iPhone app is one you built yourself (docs/ios.md): rebuild and install it again after a native change, or if you use TestFlight, upload a new build.',
    )
  } finally {
    unlock()
  }
}

const CODEX_USAGE =
  'usage: talos-app codex check | codex run --thread <id> [--dir <abs>] [--sandbox read-only|workspace-write] [--image <abs>]... -- "<prompt>"'

const USAGE = usageText(BRIDGE_VERSION)

export async function runCli(
  argv: string[],
  io: CliIO,
  envOverride?: Record<string, string | undefined>,
  deps: CliDeps = {},
): Promise<number> {
  const [cmd, ...rest] = argv
  // A thread's own session (a lead) works through its own tools: the mailbox commands read and write across threads.
  const raw = envOverride ?? process.env
  // the bridge running an approved card (card-cli.ts) is not a thread session, whatever folder it stands in
  const refusal = deps.bridgeCaller === true ? undefined : workerCliRefusal(argv, raw, deps.cwd)
  if (refusal) {
    io.err(refusal)
    return 1
  }
  const env = loadEnv(raw)
  // `adopt --dry-run` writes nothing and asks nothing, so it runs without a terminal: an installer checks adopt's refusals with
  // it before it writes anything. adopt itself (the write) stays terminal-only.
  const readOnly = cmd === 'adopt' && rest.includes('--dry-run')
  // peer and devices list|revoke are the agent's unless the lock is on (agent-cli.ts); the rest of those two stay terminal-only
  const agentCmd = agentUnlessLocked(argv)
  const gated = io.isTerminal === false && !readOnly && !agentCmd ? terminalOnly(argv) : undefined
  // the three the agent runs when the owner asked (on-request-cli.ts); typed in a terminal they are the owner's own
  {
    const no = (await import('./on-request-cli.ts')).onRequestRefusal(env, argv, Date.now(), {
      terminal: io.isTerminal !== false,
    })
    if (no) {
      io.err(no)
      return 1
    }
  }
  if (agentCmd) {
    const no = (await import('./agent-cli.ts')).agentCliRefusal(env, argv, {
      terminal: io.isTerminal !== false,
      raw,
      ...(deps.cwd ? { cwd: deps.cwd } : {}),
    })
    if (no) {
      io.err(no)
      return 1
    }
  }
  if (gated) {
    const typo = unknownSubcommand(argv)
    if (typo) {
      io.err(typo)
      return 1
    }
    io.err(
      say({
        mac: `talos-app ${gated} only runs in Terminal, typed by you. Open Terminal on your Mac and run it there; it will not run from an agent, a script or a pipe.`,
        linux: `talos-app ${gated} only runs in a terminal, typed by you. Open a terminal on this computer and run it there; it will not run from an agent, a script or a pipe.`,
        windows: `talos-app ${gated} needs a terminal, which Talos on a Windows PC doesn't offer.`,
      }),
    )
    return 1
  }
  try {
    switch (cmd) {
      case 'init':
        await cmdInit(env, rest, io)
        break
      case 'join':
        return await cmdJoinFrom(env, rest, io, deps, raw)
      case 'enroll':
        if (
          onOwnServer(env) &&
          !rest.includes('Mac app') &&
          !(rest.join(' ') === '--label Phone --no-qr' && ownPhoneReady(env.home))
        )
          throw new CliError(PHONE_NEEDS_SERVER)
        return await cmdEnroll(env, rest, io, enrollCli(env, io, deps))
      case 'enroll-own-window':
        return await (await import('./own-window.ts')).cmdOwnWindow(env, rest, io, enrollCli(env, io, deps), raw)
      case 'devices':
        await cmdDevices(env, rest, io)
        break
      case 'rotate':
        await cmdRotateGuarded(env, rest, io)
        break
      case 'status':
        await cmdStatus(env, rest, io, deps)
        break
      case 'claude':
        return await (await import('./claude-install.ts')).cmdClaude(rest, io, env, raw)
      case 'ready':
        return await (await import('./readiness.ts')).cmdReady(rest, io, env, raw)
      case 'chats':
        return await (await import('./past-chats/cli.ts')).cmdChats(rest, io, env, raw)
      case 'facts':
        return await (await import('./facts.ts')).cmdFacts(env, rest, io, deps.facts)
      case 'start':
        return await cmdStart(rest, io, deps, env.home, env.userHome)
      case 'logs':
        await cmdLogs(env, rest, io, deps, threadOfCaller(raw, deps.cwd))
        break
      case 'report':
        await cmdReport(env, rest, io, deps, raw)
        break
      case 'doctor':
        await cmdDoctor(env, rest, io, deps, raw)
        break
      case 'update':
        await cmdUpdate(rest, io, deps, envOverride ?? process.env, env.home)
        break
      case 'restore-last-good':
        return await (await import('./last-good.ts')).restoreLastGood(rest, io, envOverride) // normally dispatched by cli.ts
      case 'rollback':
        return await (await import('./rollback.ts')).runRollback(rest, io, envOverride, deps.rollback) // normally dispatched by cli.ts, which loads without this file
      case 'browser': {
        if ((rest[0] !== 'rest' && rest[0] !== 'wake') || rest.length > 1)
          throw new CliError('usage: talos-app browser rest|wake')
        if (rest[0] === 'wake') {
          await callBridge(paths(env.home).hubSock, 'browser_wake', {})
          break
        }
        const answer = await callBridge(paths(env.home).hubSock, 'browser_rest', {})
        // the app reads these words for its log (SupervisorRecovery.swift)
        io.out((answer as { rested: boolean }).rested ? 'closed the Talos browser for a while' : 'nothing was closed')
        break
      }
      case 'threads': {
        if (rest[0] !== 'rest' || rest.length > 1) throw new CliError('usage: talos-app threads rest')
        const answer = await callBridge(paths(env.home).hubSock, 'threads_rest', {})
        // the app reads the names after "waiting:" and leaves those threads alone (SupervisorRecovery.swift)
        io.out(`waiting: ${(answer as { waiting: string[] }).waiting.join(' ')}`.trim())
        break
      }
      case 'post':
        await cmdPost(env, rest, io)
        break
      case 'digest':
        await cmdDigest(env, rest, io)
        break
      case 'install-mcp':
        cmdInstallMcp(env, rest, io)
        break
      case 'adopt':
        return await (await import('./adopt.ts')).cmdAdopt(env, rest, io)
      case 'repair-agent-folder':
        return await (await import('./repair-agent-folder.ts')).cmdRepairAgentFolder(env, rest, io, raw)
      case 'codex':
        await cmdCodex(env, rest, io, deps)
        break
      case 'trust':
        return cmdTrust(env, rest, io)
      case 'peer':
        return await (await import('./peer/cli.ts')).cmdPeer(
          env,
          rest,
          io,
          () => httpFor(env, undefined, io.isTerminal !== false),
          {
            ...deps.peer,
            agent: io.isTerminal === false || deps.peerAgentProfile === true,
            agentEnv: (await import('./peer/cli.ts')).agentMarkers(raw),
          },
        )
      case 'relay':
        return (await import('./relay/cli.ts')).cmdRelay(env, rest, io, deps.relay)
      case 'slack':
        return (await import('./slack-cli.ts')).cmdSlack(env, rest, io, deps.slack)
      case 'sandbox':
        return (await import('./sandbox-cli.ts')).cmdSandbox(env, rest, io)
      case 'theme':
        return cmdTheme(env, rest, io)
      case 'lead':
        return (await import('./lead/cli.ts')).cmdLead(env, rest, io)
      case 'schedules':
        await cmdSchedules(env, rest, io)
        break
      case 'install-app-hooks':
        return (await import('./apps/cli.ts')).cmdInstallAppHooks(env, rest, io)
      case 'apps':
        return await (await import('./apps/cli.ts')).cmdApps(env, rest, io, deps.apps)
      case 'folder-drop':
        return await (await import('./files/folder-drop-cli.ts')).cmdFolderDrop(env.home, () => Bun.stdin.text())
      case 'supervise':
        return await (await import('./supervisor/cli.ts')).cmdSupervise(env, rest, io)
      case 'own-server':
        return await (await import('./own-server.ts')).cmdOwnServer(env, rest, io, ownServerDeps(env, io, deps), raw)
      case 'relay-local':
        return await (await import('./relay-local.ts')).cmdRelayLocal(env, rest, io)
      case 'install-guards':
        return (await import('./guards/install.ts')).cmdInstallGuards(env, rest, io)
      case 'guard-hook':
        return await (await import('./guards/hook.ts')).mainGuardHook(rest)
      case 'guards':
        return (await import('./guards/refresh.ts')).cmdGuards(env, rest, io)
      case 'install-ask-rules':
        await cmdInstallAskRules(env, rest, io)
        break
      case 'install-subagent-tee':
        await cmdInstallSubagentTee(env, rest, io)
        break
      case 'subagent-tee':
        return mainTee(rest) // normally dispatched by cli.ts before this module loads (docs/SUBAGENTS.md 5.2)
      case 'events':
        return cmdEvents(rest, io)
      case 'errors': {
        // With the fence off a thread reads as Main does (owner 2026-11-16): the full output. It still never closes a report.
        const threadCaller = isThreadCaller(raw, deps.cwd)
        if (threadCaller && rest[0] !== 'list' && rest[0] !== 'show') {
          io.err('talos-app: a thread session may only run errors list and errors show')
          return 1
        }
        // the one subcommand that talks to the relay (a thread's own session was refused above)
        if (rest[0] === 'requeue-bug-report')
          return await (await import('./problems/cli.ts')).cmdRequeueBugReport(rest.slice(1), io, await httpFor(env))
        return (await import('./problems/cli.ts')).cmdErrors(env, rest, io, threadCaller && !fenceOffFor(raw))
      }
      case 'search':
      case 'memory':
      case 'share':
        return await cmdV2(cmd, env, rest, io, deps)
      default:
        io.out(USAGE)
        return cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 2
    }
    return 0
  } catch (e) {
    // the extra lock (OS sandbox) keeps the Talos home read-only from a session: a write that fails there says so in one line
    const code = (e as NodeJS.ErrnoException).code
    const at = (e as NodeJS.ErrnoException).path
    if (
      (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') &&
      typeof at === 'string' &&
      at.startsWith(env.home)
    ) {
      io.err(READ_ONLY_HOME)
      return 1
    }
    io.err(
      `talos-app: ${e instanceof RelayHttpError ? `relay said ${e.status}${e.detail ? `: ${e.detail}` : ''}` : (e as Error).message}`,
    )
    return 1
  }
}

export function terminalIO(): CliIO & { inputEnded(): boolean } {
  let ended = false
  return {
    inputEnded: () => ended,
    isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
    async prompt(q) {
      process.stdout.write(q)
      for await (const line of console) return String(line)
      ended = true
      return ''
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    readSecret: readHidden,
  }
}
