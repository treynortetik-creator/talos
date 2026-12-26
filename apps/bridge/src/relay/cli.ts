// `talos-app relay connect | disconnect | update | auto on|off | status` (docs/deploy-railway.md "Keeping a release relay up to date").
//   connect      the owner's, in a terminal only: reads a Railway token hidden (never from the command line), finds out which kind it is
//                and which service is the relay, asks to confirm, and keeps the token in the key store.
//   update       the agent may run it unless "Lock Talos settings" is on (agent-cli.ts decides): one redeploy, then it watches /healthz.
//   auto on|off  whether the bridge redeploys by itself when a new release appears (relay/auto.ts). `off` is always allowed.
//   disconnect   removes what connect (or the Mac app) left here; runs again with nothing to do. Gated for an agent like `update` (agent-cli.ts).
// The token is never printed, logged or written to a file of the Talos home; the only place it goes besides Railway's one header is
// the key store (files.ts names the item).
import { basename } from 'node:path'
import { RelayConnectFile, type RelayConnectFileT, type SecretStore } from '@talos-app/protocol'
import type { CliIO } from '../cli-main.ts'
import type { BridgeEnv } from '../config.ts'
import { RelayHttp } from '../relay-http.ts'
import { compareSemver, feedDeps, loadReleases, relayReleaseState } from '../release-feed.ts'
import { openSecretStore } from '../secrets/store.ts'
import {
  connectFileExists,
  connectionFileBroken,
  forgetAttemptsIfTargetChanged,
  listRefs,
  markRef,
  newTokenRef,
  PENDING_STALE_MS,
  pinAppRelayHost,
  pinnableRelayHost,
  RAILWAY_ACCOUNT,
  RAILWAY_SERVICE,
  RELAY_PAUSED_TEXT,
  railwayStore,
  readConnection,
  readRawRef,
  readState,
  refAccount,
  relayHostOf,
  relayMatchesConnection,
  removeConnectionFiles,
  tokenAccountOf,
  unmarkRef,
  writeConnection,
  writeState,
} from './files.ts'
import { identifyToken, Railway, type RailwayAuth, RailwayError, type RailwayOptions } from './railway.ts'
import { appDetail, appFailureText, appResult, requestRedeploy } from './redeploy.ts'

/** `railway`: tests hand in their stand-in Railway here, so a run never depends on a process-wide setting another test can move. */
/** `feedUrl`: TESTS ONLY, this run's releases list (release-feed.ts feedDeps). */
/** `fetch`: TESTS ONLY, the HTTP call `relay invite` makes to the relay's public descriptor. */
/** `afterRead`: TESTS ONLY, called by `relay auto` between its first read of the file and the one it writes from. */
export type RelayCliDeps = {
  secrets?: SecretStore
  railway?: RailwayOptions
  feedUrl?: string
  fetch?: typeof fetch
  afterRead?: () => void
}

export const RELAY_USAGE = `usage: talos-app relay connect | status | update | auto on|off | disconnect | invite --host <host> [--json]
  connect      let this computer update your online relay (you paste a Railway token; terminal only)
  status       what is connected, whether auto-update is on, and the last update
  update       move your online relay to the newest release now
  auto on|off  update the relay by itself when a new release appears
  disconnect   forget the token and stop updating the relay
  invite       make the one-time link that lets someone join your relay (prints the link and JOIN_CODE)`

const HOST_CHANGED_HINT =
  "this install's relay address is no longer the one your saved Railway service was connected for (or the connection does not record it), so nothing was redeployed. Run talos-app relay connect again."

export const POLL_MS = 10_000
export const POLL_LIMIT = 60 // ten minutes of ten-second looks

const NOT_CONNECTED_HINT =
  "this relay isn't connected for updates: run talos-app relay connect once, in a terminal. Railway updates an image relay within a few hours; to update now, redeploy it in Railway."
/** How many times the older-bridges copy is redone while the connection file keeps changing under it. */
const MIRROR_PASSES = 5
const ID_SHAPE = /^[A-Za-z0-9_-]{8,80}$/
const TOKEN_SHAPE = /^[A-Za-z0-9_.-]{8,200}$/

const fail = (io: Pick<CliIO, 'err'>, text: string): number => {
  io.err(`talos-app: ${text}`)
  return 1
}

export async function cmdRelay(env: BridgeEnv, args: string[], io: CliIO, deps: RelayCliDeps = {}): Promise<number> {
  const [sub, ...rest] = args
  const secrets = async (): Promise<SecretStore> => deps.secrets ?? (await openSecretStore({ home: env.home }))
  try {
    switch (sub) {
      case 'connect':
        return await connect(env, rest, io, secrets, deps.railway)
      case 'invite':
        return await (await import('./invite-cli.ts')).cmdRelayInvite(rest, io, deps.fetch)
      case 'status':
        return status(env, io)
      case 'update':
        return await update(env, io, secrets, deps.railway, deps.feedUrl)
      case 'auto':
        return autoSwitch(env, rest, io, deps.afterRead)
      case 'disconnect':
        if (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help') {
          io.out(RELAY_USAGE)
          return 0
        }
        if (rest.length > 0) {
          io.err('usage: talos-app relay disconnect')
          return 2
        }
        return await disconnect(env, io, secrets)
      default:
        io.err(RELAY_USAGE)
        return 2
    }
  } catch (e) {
    return fail(io, e instanceof RailwayError ? e.message : (e as Error).message)
  }
}

// ---- connect --------------------------------------------------------------------------------------------------------------------

const hostOf = relayHostOf

async function ask(io: CliIO, question: string): Promise<string> {
  return (await io.prompt(question)).trim()
}

async function connect(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  secrets: () => Promise<SecretStore>,
  railway?: RailwayOptions,
): Promise<number> {
  if (args.length > 0)
    return fail(
      io,
      'a Railway token never goes on the command line (it would stay in your shell history and show in the process list). Run "talos-app relay connect" with nothing after it; the token is asked for, and not shown as you type.',
    )
  const existing = readConnection(env.home)?.file
  if (existing?.via === 'app')
    return fail(
      io,
      'your relay was set up by the Talos app, which holds its own Railway login. Run "talos-app relay disconnect" first if you want to use a pasted token instead.',
    )
  if (connectionFileBroken(env.home))
    return fail(
      io,
      `${env.home}/relay-connect.json is there but not readable (a symlink, or not what this version writes). Remove it, then connect again.`,
    )
  io.out('To let this computer update your relay, make a Railway project token for it:')
  io.out("  1. Open your relay's project in the Railway dashboard.")
  io.out(
    "  2. Project → Settings → Tokens, choose the relay's environment (for example production), and create a token.",
  )
  io.out(
    "  3. Copy it and paste it below. It is not shown as you type, and it is kept in this computer's key store only.",
  )
  const token = (await (io.readSecret ? io.readSecret('Railway token: ') : io.prompt('Railway token: '))).trim()
  if (!TOKEN_SHAPE.test(token))
    return fail(io, "that doesn't look like a Railway token (letters, digits, - and _ only). Nothing was stored.")

  const ident = await identifyToken(token, railway)
  let auth: RailwayAuth
  if (ident.kind === 'project') {
    auth = { kind: 'project', token }
    io.out(
      "That is a project token: this token can read your relay's settings. Talos uses it to redeploy the relay, and for nothing else.",
    )
  } else {
    auth = { kind: 'account', token }
    io.out(
      'That is an account or workspace token: this key can change every project in your Railway account; a project key is safer.',
    )
    io.out('Make a project token as above instead, unless you really want this one kept here.')
    if ((await ask(io, 'Type yes to keep it anyway: ')).toLowerCase() !== 'yes')
      return fail(io, 'not kept. Nothing was stored.')
  }
  const rw = new Railway(auth, railway)
  const picked = await pickService(rw, ident, env, io)
  if (typeof picked === 'number') return picked
  io.out(`relay service: ${picked.serviceName}, environment ${picked.environmentName}`)
  const sure = (await ask(io, 'Is that your relay? [y/N]: ')).toLowerCase()
  if (sure !== 'y' && sure !== 'yes') return fail(io, 'not connected. Nothing was stored.')

  const record = RelayConnectFile.parse({
    v: 1,
    via: 'token',
    kind: ident.kind,
    project_id: picked.projectId,
    environment_id: picked.environmentId,
    service_id: picked.serviceId,
    service_name: picked.serviceName,
    environment_name: picked.environmentName,
    ...(picked.domain ? { domain: picked.domain } : {}),
    ...(hostOf(env.relayUrl) ? { relay_host: hostOf(env.relayUrl) } : {}),
    auto_update: true,
    connected_at: io.now(),
  })
  const store = railwayStore(await secrets(), env.home)
  // This connect keeps its token under an account of its own, `relay:<ref>`, and the file it writes names that ref. The ref is marked
  // first (files.ts: so an item no file names can still be found and removed), then the token goes, then the file (one atomic
  // rename): whichever connect writes the file last leaves a file that names its own token, so overlapping connects can never pair
  // one's token with the other's kind, and no lock is needed.
  const ref = newTokenRef()
  const mine = refAccount(ref)
  const drop = async (): Promise<void> => {
    try {
      await store.delete(RAILWAY_SERVICE, mine)
      unmarkRef(env.home, ref)
    } catch {
      // the item may be there: its mark stays, and the next connect or disconnect removes it
    }
  }
  try {
    markRef(env.home, ref, 'pending')
  } catch (e) {
    return fail(io, `${(e as Error).message} Nothing was kept.`)
  }
  try {
    await store.set(RAILWAY_SERVICE, mine, token)
  } catch (e) {
    await drop()
    throw e
  }
  // the connection this one replaces, from the raw file alone (a file this version cannot fully read still names its item)
  const replaced = readRawRef(env.home)
  try {
    writeConnection(env.home, { ...record, credential_ref: ref })
  } catch (e) {
    await drop()
    return fail(io, `${(e as Error).message} Nothing was kept.`)
  }
  // the old relay's attempt files: a file that cannot be removed is said at the end, with a non-zero exit
  const stuck = forgetAttemptsIfTargetChanged(env.home, existing, record)
  // one read-back of its own item: a key store that took the write but does not hold it is said, not hidden. (Another connect's
  // cleanup may have removed an item that was still pending; the token is in hand, so it is written once more.)
  let seen: string | undefined
  try {
    seen = await store.get(RAILWAY_SERVICE, mine)
    if (seen === undefined) {
      await store.set(RAILWAY_SERVICE, mine, token)
      seen = await store.get(RAILWAY_SERVICE, mine)
    }
  } catch (e) {
    return fail(
      io,
      `the token and the connection file were written, but could not be checked: the key store could not be read (${(e as Error).message}). Run talos-app doctor to see whether the connection works.`,
    )
  }
  if (seen !== token)
    return fail(
      io,
      'the key store did not keep the token (it reads back differently). Run talos-app relay connect again.',
    )
  try {
    markRef(env.home, ref, 'done')
  } catch {
    // stays "pending": it is cleaned as a dead connect's mark after ten minutes
  }
  // Every marked item the file does not name goes (the replaced connection's, this one's own if it lost an overlap, strays of
  // connects that died); a connect still running is left alone. The file is re-read before each delete, so an item it names by then
  // is kept. A refused delete keeps the mark, and is said.
  const doomed = new Set<string>()
  if (replaced && replaced !== ref) doomed.add(replaced)
  for (const m of listRefs(env.home))
    if (m.state === 'done' || io.now() - m.at > PENDING_STALE_MS || io.now() < m.at - PENDING_STALE_MS)
      doomed.add(m.ref)
  for (const r of doomed) {
    if (readRawRef(env.home) === r) continue
    try {
      await store.delete(RAILWAY_SERVICE, refAccount(r))
      unmarkRef(env.home, r)
    } catch {
      try {
        markRef(env.home, r, 'done')
      } catch {
        // the note below still says it
      }
      io.out(
        `Note: an older saved Railway token (key store item "${refAccount(r)}") could not be removed. It is not used.`,
      )
    }
  }
  let mirrorLeft = false
  let disconnected = false // a disconnect finished while this ran
  const lastCheckGone = (): boolean => {
    try {
      return !connectFileExists(env.home)
    } catch {
      return false
    }
  }
  // Older bridges (a rolled-back one, an older app) read the fixed item `relay` only: it mirrors the token the file now names.
  try {
    // Each pass copies the token the file names now; it is done when the file names the same ref after the write. Another connect
    // landing meanwhile (a stale set of ours, or its own) makes a further pass; a disconnect that finished meanwhile (no file at
    // all) wins: the copy is removed. A file with no ref is an old-format one, whose token is the fixed item itself.
    // The copy for older versions goes when nothing true can be put there; a delete that fails leaves a token, which is said by name.
    // True when no file is at the connection path. A stat error other than "not there" is said on its own line, and counts as present.
    const fileGone = (): boolean => {
      try {
        return !connectFileExists(env.home)
      } catch (e) {
        io.out(
          `Note: the connection file could not be checked (${(e as Error).message}), so the copy of the token for older Talos versions was left as it is.`,
        )
        return false
      }
    }
    const removeMirror = async (why: string): Promise<void> => {
      disconnected = true
      try {
        await store.delete(RAILWAY_SERVICE, RAILWAY_ACCOUNT)
        io.out(`Note: ${why}, so the copy of the token for older Talos versions was removed too.`)
      } catch (e) {
        mirrorLeft = true
        io.err(
          `talos-app: ${why}, but the copy of the token for older Talos versions could not be removed (${(e as Error).message}). Remove the item "${RAILWAY_ACCOUNT}" of "${RAILWAY_SERVICE}" in the key store by hand.`,
        )
      }
    }
    let settled = false
    for (let pass = 0; pass < MIRROR_PASSES && !settled; pass++) {
      const named = readRawRef(env.home)
      if (named) {
        const t = await store.get(RAILWAY_SERVICE, refAccount(named))
        if (t !== undefined) await store.set(RAILWAY_SERVICE, RAILWAY_ACCOUNT, t)
        else await removeMirror('the connection names a token that is not stored')
      } else if (fileGone()) {
        await removeMirror('the relay was disconnected while this ran')
      }
      settled = readRawRef(env.home) === named
    }
    // Gave up on a connection that kept changing: if the file is gone by now, the disconnect won and the copy goes too.
    if (!settled) {
      if (fileGone()) await removeMirror('the relay was disconnected while this ran')
      else throw new Error('the connection kept changing')
    }
  } catch {
    io.out(
      'Note: the copy of the token that older Talos versions read could not be written. This version is not affected.',
    )
  }
  if (stuck.length > 0) {
    io.err(
      `talos-app: relay connect is incomplete: ${stuck.map((p) => basename(p)).join(', ')} (kept from the relay connected before) could not be removed from ${env.home}. Check the folder's permissions, then run this again.`,
    )
    return 1
  }
  if (disconnected && lastCheckGone()) {
    io.err(
      'talos-app: the relay is not connected: it was disconnected while this ran. Run talos-app relay connect again.',
    )
    return 1
  }
  io.out(
    'Connected: auto-update is on, so your online relay moves to each new release by itself (talos-app relay auto off turns it off).',
  )
  io.out('talos-app relay update updates it now; talos-app relay disconnect forgets the token.')
  return mirrorLeft ? 1 : 0
}

type Picked = {
  projectId: string
  environmentId: string
  serviceId: string
  serviceName: string
  environmentName: string
  domain?: string
}

/** Which service is the relay: matched by this home's relay address against the services' domains, else the owner pastes its id. */
async function pickService(
  rw: Railway,
  ident: Awaited<ReturnType<typeof identifyToken>>,
  env: BridgeEnv,
  io: CliIO,
): Promise<Picked | number> {
  const host = hostOf(env.relayUrl)
  const askId = async (what: string): Promise<string | undefined> => {
    const id = await ask(io, `${what} (Railway: the service's Settings, "Service ID"): `)
    return ID_SHAPE.test(id) ? id : undefined
  }
  let projectId: string
  let environmentId: string
  let serviceId: string | undefined
  let serviceName = ''
  let domain: string | undefined
  if (ident.kind === 'project') {
    projectId = ident.projectId
    environmentId = ident.environmentId
    const proj = await rw.project(projectId)
    const matches: Array<{ id: string; name: string }> = []
    if (host)
      for (const s of proj.services.slice(0, 25)) {
        const doms = await rw.domains(projectId, environmentId, s.id).catch(() => [] as string[])
        if (doms.includes(host)) matches.push(s)
      }
    if (matches.length === 1) {
      serviceId = (matches[0] as { id: string }).id
      serviceName = (matches[0] as { name: string }).name
      domain = host
    } else {
      const id = await askId("Paste your relay's service ID")
      const found = id ? proj.services.find((s) => s.id === id) : undefined
      if (!id) return fail(io, "that isn't a service ID. Nothing was stored.")
      if (!found) return fail(io, "that service isn't in this token's project. Nothing was stored.")
      serviceId = id
      serviceName = found.name
    }
    const envName = proj.environments.find((e) => e.id === environmentId)?.name ?? "this token's environment"
    return { projectId, environmentId, serviceId, serviceName, environmentName: envName, ...(domain ? { domain } : {}) }
  }
  const id = await askId("Paste your relay's service ID")
  if (!id) return fail(io, "that isn't a service ID. Nothing was stored.")
  const svc = await rw.service(id)
  projectId = svc.projectId
  const proj = await rw.project(projectId)
  let envId = svc.environmentIds.length === 1 ? svc.environmentIds[0] : undefined
  if (!envId && host)
    for (const e of svc.environmentIds)
      if ((await rw.domains(projectId, e, id).catch(() => [] as string[])).includes(host)) envId = e
  if (!envId)
    return fail(
      io,
      'that service runs in more than one environment. Make a project token for the environment your relay uses and connect with that. Nothing was stored.',
    )
  if (host && (await rw.domains(projectId, envId, id).catch(() => [] as string[])).includes(host)) domain = host
  return {
    projectId,
    environmentId: envId,
    serviceId: id,
    serviceName: svc.name,
    environmentName: proj.environments.find((e) => e.id === envId)?.name ?? "the relay's environment",
    ...(domain ? { domain } : {}),
  }
}

// ---- status, disconnect, auto ---------------------------------------------------------------------------------------------------

const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`

export function describeConnection(c: RelayConnectFileT): string {
  return c.via === 'app' ? 'set up by the Talos app' : `connected through a pasted ${c.kind ?? 'project'} token`
}

function status(env: BridgeEnv, io: CliIO): number {
  const c = readConnection(env.home)?.file
  if (!c) {
    io.out(
      connectionFileBroken(env.home)
        ? 'relay updates: relay-connect.json is not readable'
        : 'relay updates: not connected (talos-app relay connect)',
    )
    return 0
  }
  io.out(`relay updates: ${describeConnection(c)}`)
  if (c.service_name || c.environment_name)
    io.out(
      `  ${c.service_name ? `service ${c.service_name}` : ''}${c.service_name && c.environment_name ? ', ' : ''}${c.environment_name ? `environment ${c.environment_name}` : ''}`,
    )
  io.out(`  auto-update: ${c.auto_update ? 'on' : 'off'}`)
  if (env.relayUrl && !relayMatchesConnection(c, env.relayUrl)) {
    // an app-made record that names no address yet is waiting for its first automatic check to record one: pending, not paused
    if (c.via === 'app' && !c.relay_host && !c.domain && pinnableRelayHost(env.relayUrl))
      io.out('  the relay address is recorded at the next automatic check.')
    else io.out(`  ${RELAY_PAUSED_TEXT.replaceAll('`', '')}`)
  }
  const a = readState(env.home).attempt
  io.out(
    `  last attempt: ${a ? `to ${a.release} on ${when(a.at)}, ${a.state === 'on' ? 'it worked' : a.state === 'sent' ? 'not confirmed yet' : `it didn't work${a.reason ? ` (${a.reason}${a.detail ? `; the app said: ${a.detail}` : ''})` : ''}`}` : 'none'}`,
  )
  return 0
}

async function disconnect(env: BridgeEnv, io: CliIO, secrets: () => Promise<SecretStore>): Promise<number> {
  const conn = readConnection(env.home)
  const c = conn?.file
  const hadFile = c !== undefined || connectionFileBroken(env.home)
  // Every item that may hold a token of this home: the one the file names (read from the raw file, so a damaged file still gives it
  // up), every marked ref (connects that did not finish, lost an overlap or had a delete refused) and the fixed item `relay`, which is
  // the old format's token and the copy older versions read.
  const named = readRawRef(env.home)
  const marked = listRefs(env.home).map((m) => m.ref)
  const refs = [...new Set([...(named ? [named] : []), ...marked])]
  let code = 0
  let hadToken = false
  let removed = 0
  if (c?.via !== 'app') {
    // looked for even with no file (a connect that stopped half way); an item is deleted only if it is there
    try {
      const store = railwayStore(await secrets(), env.home)
      for (const account of [...refs.map(refAccount), RAILWAY_ACCOUNT]) {
        try {
          if ((await store.get(RAILWAY_SERVICE, account)) !== undefined) {
            hadToken = true
            await store.delete(RAILWAY_SERVICE, account)
            removed++
          }
          if (account !== RAILWAY_ACCOUNT) unmarkRef(env.home, account.slice('relay:'.length))
        } catch (e) {
          code = 1
          // the file goes below, so the item is marked: the next connect or disconnect finds it again
          if (account !== RAILWAY_ACCOUNT)
            try {
              markRef(env.home, account.slice('relay:'.length), 'done')
            } catch {
              // the line below names it
            }
          io.err(
            `talos-app: the Railway token could not be checked or removed in the key store (${(e as Error).message}). Remove the item "${account}" of "${RAILWAY_SERVICE}" by hand; running this again or connecting again will also try.`,
          )
        }
      }
    } catch (e) {
      code = 1
      io.err(
        `talos-app: the Railway token could not be checked or removed in the key store (${(e as Error).message}). Remove it by hand, or run this again.`,
      )
    }
  }
  if (!hadFile && !hadToken && code === 0) {
    io.out('relay updates: not connected, nothing to remove.')
    return 0
  }
  const stuck = removeConnectionFiles(env.home)
  if (stuck.length > 0) {
    io.err(
      `talos-app: relay disconnect is incomplete: ${stuck.map((p) => basename(p)).join(', ')} could not be removed from ${env.home}. Check the folder's permissions, then run this again.`,
    )
    return 1
  }
  // A connect's mirror write can land between the item deletes above and the file's removal: once the file is gone, the fixed item
  // is looked at again (a connect that settles after this sees no file and removes its own write).
  if (c?.via !== 'app') {
    try {
      const store = railwayStore(await secrets(), env.home)
      if ((await store.get(RAILWAY_SERVICE, RAILWAY_ACCOUNT)) !== undefined) {
        await store.delete(RAILWAY_SERVICE, RAILWAY_ACCOUNT)
        removed++
      }
    } catch (e) {
      code = 1
      io.err(
        `talos-app: the Railway token could not be checked or removed in the key store (${(e as Error).message}). Remove the item "${RAILWAY_ACCOUNT}" of "${RAILWAY_SERVICE}" by hand, or run this again.`,
      )
    }
  }
  if (c?.via === 'app')
    io.out("Forgot this relay's connection here. The Talos app's Railway login is removed in the Talos app.")
  else
    io.out(
      `Disconnected: ${removed > 0 && code === 0 ? 'the token is forgotten' : code !== 0 ? 'the token could NOT be removed from the key store (see above)' : 'there was no token to forget'}${hadFile ? ' and the connection file is removed' : ''}; your relay is no longer updated from here.`,
    )
  return code
}

function autoSwitch(env: BridgeEnv, args: string[], io: CliIO, afterRead?: () => void): number {
  const want = args[0]
  if ((want !== 'on' && want !== 'off') || args.length !== 1) {
    io.err('usage: talos-app relay auto on|off')
    return 2
  }
  if (!readConnection(env.home)) return fail(io, 'not connected. Run talos-app relay connect first.')
  afterRead?.()
  // The file is read again right before the write, so a connect that finished in between (a new ref, its own kind) is not undone:
  // the file as it is NOW, with only this one field changed (a field a newer version, or the Talos app, put there is kept).
  const c = readConnection(env.home)
  if (!c) return fail(io, 'not connected. Run talos-app relay connect first.')
  const on = want === 'on'
  writeConnection(env.home, { ...c.raw, auto_update: on })
  io.out(
    `auto-update is ${want}${on ? ': your relay moves to each new release by itself.' : ': your relay is only updated by talos-app relay update.'}`,
  )
  return 0
}

// ---- update ---------------------------------------------------------------------------------------------------------------------

async function update(
  env: BridgeEnv,
  io: CliIO,
  secrets: () => Promise<SecretStore>,
  railway?: RailwayOptions,
  feedUrl?: string,
): Promise<number> {
  if (!readConnection(env.home)) return fail(io, NOT_CONNECTED_HINT)
  if (!env.relayUrl) return fail(io, 'this install has no relay URL, so there is no relay to update.')
  // an app-made connection without `relay_host` gets the configured one recorded first; when that cannot be written, nothing is redeployed
  const pin = pinAppRelayHost(env.home, env.relayUrl, (l) => io.out(l))
  if (pin === 'failed') return fail(io, HOST_CHANGED_HINT)
  // the file changed under the pin (a connect landed): nothing is redeployed from the older copy; running this again reads the new file
  if (pin === 'skipped')
    return fail(io, 'the relay connection changed while it was being read. Run talos-app relay update again.')
  const first = readConnection(env.home)
  const c = first?.file
  if (!c) return fail(io, NOT_CONNECTED_HINT)
  // The saved service was matched to this domain at connect time; a different relay address is a different relay.
  if (!relayMatchesConnection(c, env.relayUrl)) return fail(io, HOST_CHANGED_HINT)
  const http = new RelayHttp(env.relayUrl, () => {
    throw new Error('no key needed')
  })
  let health: Awaited<ReturnType<RelayHttp['healthz']>>
  try {
    health = await http.healthz()
  } catch (e) {
    return fail(io, `your relay didn't answer (${(e as Error).message}), so it wasn't updated.`)
  }
  const got = typeof health.release === 'string' ? await loadReleases(feedDeps(env, io.now, feedUrl)) : undefined
  const state = relayReleaseState({ release: health.release, version: health.version }, got?.versions, got?.failure)
  if (state.state === 'not-a-release') return fail(io, "your relay deploys from main; it isn't updated from releases.")
  if (state.state === 'unknown')
    return fail(
      io,
      "can't tell which release is the newest right now (the releases list isn't reachable). Try again in a few minutes.",
    )
  if (state.state !== 'behind') {
    io.out(
      `your relay is already on ${state.relay}${state.state === 'latest' ? ', the latest release' : ', newer than the latest published release'}. Nothing to do.`,
    )
    return 0
  }
  const target = state.latest
  // the token is the one the file names NOW: a connect may have replaced the file (and its token) while the checks above ran
  const live = readConnection(env.home)
  if (!live) return fail(io, NOT_CONNECTED_HINT)
  // the file read again is the one the request is built from, so the address is checked against it too
  if (!relayMatchesConnection(live.file, env.relayUrl)) return fail(io, HOST_CHANGED_HINT)
  // The attempt goes on disk as "sent" BEFORE the request, as the automatic look does: a look that reads the health while the request is
  // out then finds it and follows it, instead of sending a second redeploy for the same release.
  const claim = { release: target, at: io.now(), state: 'sent', by: 'cli', via: c.via } as const
  record(env.home, claim)
  let out: Awaited<ReturnType<typeof requestRedeploy>>
  try {
    out = await requestRedeploy(live.file, target, {
      home: env.home,
      now: io.now,
      secrets,
      account: tokenAccountOf(live),
      ...(railway ? { railway } : {}),
    })
  } catch (e) {
    // requestRedeploy answers a failure as a value; this is for one it did not expect. The claim never stays "sent" with nothing behind it.
    out = {
      ok: false,
      code: 'other',
      text: `the request could not be sent (${(e as Error).message})`,
      short: 'the request could not be sent',
    }
  }
  if (!out.ok) {
    record(env.home, { ...claim, at: io.now(), state: 'failed', reason: out.text })
    return fail(io, `your relay didn't update to ${target}: ${out.text}`)
  }
  record(env.home, { ...claim, at: io.now(), ...(out.id ? { id: out.id } : {}) })
  io.out(`redeploying your relay (on ${state.relay}, moving to ${target})…`)
  let shown = `on ${state.relay}`
  // the ten minutes are measured on the clock too: a Mac that slept past them stops at its first look after waking
  const deadline = io.now() + POLL_LIMIT * POLL_MS
  for (let i = 0; i < POLL_LIMIT; i++) {
    await io.sleep(Math.max(1, Math.min(POLL_MS, deadline - io.now())))
    const result = appResult(c, env.home, out.id, target)
    let now: string
    try {
      const h = await http.healthz()
      now =
        typeof h.release === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(h.release)
          ? `on ${h.release}`
          : 'back, but not on a release'
      if (now.startsWith('on ') && compareSemver(h.release as string, target) >= 0) {
        io.out(`relay is on ${h.release}`)
        record(env.home, { release: target, at: io.now(), state: 'on', by: 'cli', via: c.via })
        return 0
      }
    } catch {
      now = 'restarting'
    }
    // the relay on the target is the proof: an app answer that said no does not undo it
    if (result.state === 'failed') {
      const text = appFailureText(result.code)
      const detail = appDetail(result.detail)
      record(env.home, {
        release: target,
        at: io.now(),
        state: 'failed',
        by: 'cli',
        via: c.via,
        reason: text,
        ...(detail ? { detail } : {}),
      })
      return fail(io, `your relay didn't update to ${target}: ${text}`)
    }
    if (now !== shown) {
      io.out(`relay is ${now === 'restarting' ? 'restarting…' : now}`)
      shown = now
    }
    if (io.now() >= deadline) break
  }
  const text = `it was still ${shown} after 10 minutes. Railway may still be deploying: run talos-app doctor in a little while.`
  record(env.home, {
    release: target,
    at: io.now(),
    state: 'failed',
    by: 'cli',
    via: c.via,
    reason: 'still not on it after 10 minutes',
    ...(shown === 'restarting' ? { took_down: true } : {}),
  })
  return fail(io, `your relay didn't update to ${target}: ${text}`)
}

function record(home: string, attempt: NonNullable<ReturnType<typeof readState>['attempt']>): void {
  try {
    writeState(home, { ...readState(home), attempt })
  } catch {
    // the record is for status and the backoff only; an update that ran is not undone because it could not be written
  }
}
