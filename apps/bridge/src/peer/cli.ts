// `talos-app peer create|add|list|remove|rotate` (docs/LINKED-AGENTS.md): linking this Talos to another of the owner's own.
// The agent runs these itself unless "Lock Talos settings" is on (agent-cli.ts decides; owner ruling 2026-11-19). In a terminal a
// secret is shown once on create/rotate and is read on `add` (no echo). From an agent run it is never printed: create/rotate write it
// to <home>/peer-secrets/<name>.secret and `add --secret-file` reads that file. Never from the command line.
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  PEER_DAILY_CAP_DEFAULT,
  PEER_DAILY_CAP_MAX,
  PEER_MAX,
  PeerConfig,
  PeerName,
  type SecretStore,
} from '@talos-app/protocol'
import type { RelayCalls } from '../cli-link.ts'
import type { CliIO } from '../cli-main.ts'
import { type BridgeEnv, paths } from '../config.ts'
import { ConfigFile } from '../config-file.ts'
import { openHistory } from '../history-store.ts'
import { type RelayHttp, RelayHttpError } from '../relay-http.ts'
import { openSecretStore } from '../secrets/store.ts'
import { isStatusBody } from './fleet-follower.ts'
import { PeerLedger } from './ledger.ts'
import { type LinkCliDeps, type LinkEnv, runLink } from './link-cli.ts'
import {
  addInboundPeer,
  damagedMayBe,
  PEER_SECRET_SERVICE,
  peerSecretAccount,
  readInboundList,
  readInboundPeers,
  removeInboundPeer,
} from './records.ts'
import { relinkLine } from './relink.ts'
import {
  checkPeerSecretPath,
  deleteIfSame,
  deletePeerSecretFile,
  type FileId,
  readSecretFile,
  writePeerSecretFile,
} from './secret-file.ts'
import { peerScopedStore } from './secret-store.ts'
import { utcDayStart } from './service.ts'
import { validPeerSecret } from './sign.ts'

export const PEER_USAGE = `usage: talos-app peer link <name> [--cap N]          (shows ONE code; give it to your other Talos)
       talos-app peer accept <code> --name <name> [--cap N]   (on the other Talos: paste the code; <name> is what you call the first one)
       talos-app peer create <name> [--cap N]
       talos-app peer add <name> --url <https inbox url> [--cap N] [--secret-file <file>]   (the secret is asked for, or read from the file; never typed on the command line)
       talos-app peer fleet <name> on|off      (the owner's own machines only; typed at the computer, on both machines)
       talos-app peer list | peer remove <name> [--inbox-only] | peer rotate <name> | peer secret-forget <name>
The one-paste link: on the first Talos run "peer link work" (work is what it calls the second one) and give the code it prints to the
second Talos, which runs "peer accept <code> --name home" (home is what the second one calls the first). The code works once, for 15 minutes.
The manual two-step link, if that cannot be used, takes both directions. On each install: "peer create <name>" makes an inbox: in a terminal it prints an inbox
url and a secret once; run by your agent it prints the url and writes the secret to a file (<talos home>/peer-secrets/<name>.secret).
Give both to the OTHER install, which runs "peer add <name> --url <url>" and pastes the secret when asked, or "--secret-file <file>"
(the file is deleted once stored). The creator's file is deleted when the first message arrives; "peer secret-forget <name>" deletes it by
hand. <name> is what this install calls the other one (for example work).`

const OPTIONS = {
  cap: { type: 'string' },
  url: { type: 'string' },
  'secret-file': { type: 'string' },
  name: { type: 'string' },
  'inbox-only': { type: 'boolean' },
} as const

export type PeerCliDeps = {
  /** `peer accept`: the redeem call and the name lookup behind it (tests). */
  link?: LinkCliDeps
  secrets?: SecretStore /** Run with no terminal (an agent): no secret is printed or read from stdin. */
  agent?: boolean
  /** The agent markers in the environment (CLAUDECODE or TALOS_APP_WORKER_NONCE; cli-main.ts sets it): with `agent` or no terminal, a run is an agent's for the owner-only fleet paths. */
  agentEnv?: boolean
  /** Tests: removes an agent run's secret file (default: deletePeerSecretFile). */
  deleteSecretFile?: (home: string, name: string) => boolean
}

const fail = (io: Pick<CliIO, 'err'>, text: string): number => {
  io.err(`talos-app: ${text}`)
  return 1
}

/** The one line an agent run of `create` ends with: what to carry where. */
const secretCarryLine = (name: string, url: string): string =>
  `Carry the inbox URL and that file to the other install and run there: talos-app peer add <the name it calls this one> --url ${url} --secret-file <file>. The file is deleted when the first message arrives (or run: talos-app peer secret-forget ${name}).`

const parseCap = (v: string | undefined): number | undefined | 'bad' => {
  if (v === undefined) return undefined
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= PEER_DAILY_CAP_MAX ? n : 'bad'
}

/** The agent markers in an environment: the same two signals `join` goes by (cli-main.ts). */
export const agentMarkers = (raw: Record<string, string | undefined>): boolean =>
  Boolean(raw.CLAUDECODE || raw.TALOS_APP_WORKER_NONCE)

/** Is this run an agent's, for what only the owner may do at the computer: no terminal, the agent profile, or an agent marker. */
const byAgent = (io: Pick<CliIO, 'isTerminal'>, deps: PeerCliDeps): boolean =>
  deps.agent === true || deps.agentEnv === true || io.isTerminal === false

export async function cmdPeer(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  http: () => Promise<RelayCalls>,
  deps: PeerCliDeps = {},
): Promise<number> {
  return runPeer(env, args, io, http, deps)
}

/**
 * Saves the local record of an inbox just made on the relay. The record is what `peer remove` and a retry go by, so when it cannot be
 * saved the new inbox is taken off the relay again and the same `peer create` can be run once more. Each clean-up step runs whatever
 * the others did, and the owner is told which ones failed. The command named for a failed relay clean-up is `--inbox-only`: it removes
 * only the inbox, never an outbound link of the same name (its config entry, key or queued messages). Returns an exit code when
 * saving failed, undefined when the record was saved.
 */
async function keepInboundRecord(
  env: BridgeEnv,
  io: CliIO,
  http: () => Promise<RelayCalls>,
  deps: PeerCliDeps,
  name: string,
  connId: string,
  secretFile?: { kind: 'create'; at: number },
): Promise<number | undefined> {
  try {
    addInboundPeer(env.home, { name, conn_id: connId, ...(secretFile ? { secret_file: secretFile } : {}) })
    return undefined
  } catch (e) {
    const why = (e as Error).message
    const left: string[] = []
    if (secretFile) {
      try {
        ;(deps.deleteSecretFile ?? deletePeerSecretFile)(env.home, name) // an agent run had written the secret file first
      } catch (err) {
        left.push(`its secret file could not be deleted (${(err as Error).message}); delete it yourself`)
      }
    }
    try {
      await (await http()).deletePeer(name)
    } catch {
      left.push(
        `the inbox is still on your relay: run "talos-app peer remove ${name} --inbox-only" (it removes only that inbox)`,
      )
    }
    return fail(
      io,
      `the inbox "${name}" was not kept: its record could not be saved here (${why}).${left.length ? ` Left over: ${left.join('; ')}.` : ' Nothing was left behind; run the command again.'}`,
    )
  }
}

/** `peer remove <name> --inbox-only`: takes the inbox off the relay, with its local record and secret file, and nothing else. */
async function removeInboxOnly(
  env: BridgeEnv,
  io: CliIO,
  http: () => Promise<RelayCalls>,
  name: string,
): Promise<number> {
  try {
    await (await http()).deletePeer(name)
  } catch (e) {
    if (!(e instanceof RelayHttpError && e.status === 404))
      return fail(
        io,
        `could not remove the inbox "${name}" from your relay (${(e as Error).message}). Run this again when it is reachable.`,
      )
  }
  let local = false
  try {
    const r = removeLocal(env, io, name)
    local = r.removed
    if (deletePeerSecretFile(env.home, name)) local = true
    if (r.damaged) return 1
  } catch (e) {
    return fail(
      io,
      `the inbox "${name}" is gone from your relay, but a local file could not be removed (${(e as Error).message}).`,
    )
  }
  // The relay answers a delete of an absent name as done, so only the local record and secret file say whether there was anything.
  if (!local)
    io.out(
      `There was no local record of an inbox "${name}", so nothing was removed here (the relay has none of that name now). An outbound link of that name was not touched.`,
    )
  else io.out(`Removed only the inbox "${name}". An outbound link of that name was not touched.`)
  return 0
}

/** An agent run's new secret goes to its file before the record is saved. The path, or an exit code when it could not be written. */
function writeCreatedSecret(env: BridgeEnv, io: CliIO, name: string, secret: string): string | number {
  try {
    return writePeerSecretFile(env.home, name, secret)
  } catch (e) {
    return fail(
      io,
      `the inbox "${name}" was made on your relay but its secret could not be written (${(e as Error).message}). Run "talos-app peer remove ${name} --inbox-only" and then "talos-app peer create ${name}" again.`,
    )
  }
}

/**
 * `peer remove`: clears the revoked mark and cancels what was queued for the peer, so linking the same name again never sends it.
 * Returns how many cancelled messages the owner would have seen (job-status frames are not counted).
 */
function retireQueued(env: BridgeEnv, name: string): number {
  const rows =
    withLedger(env, (l) => {
      l.clearRevoked(name)
      return l.retirePending(name)
    }) ?? []
  return rows.filter((r) => !isStatusBody(r.body)).length
}

/**
 * Removes the local record of `name`. When no well-formed record of that name was there, a damaged entry that may be this agent stays in
 * peers-inbound.json and its held messages would be shown after the file is repaired: says so, and `damaged` is true. Throws when the
 * list cannot be read.
 */
function removeLocal(env: BridgeEnv, io: CliIO, name: string): { removed: boolean; damaged: boolean } {
  const good = readInboundList(env.home)?.peers.some((p) => p.name === name) === true
  const removed = removeInboundPeer(env.home, name)
  return { removed, damaged: !good && damageLeft(env, io, name) }
}

/** Tells the owner of the damaged entries that may be `name`; true when there are any. */
function damageLeft(env: BridgeEnv, io: CliIO, name: string): boolean {
  const left = damagedMayBe(readInboundList(env.home) ?? { peers: [], damaged: [] }, name).length
  if (left > 0)
    io.err(
      `talos-app: peers-inbound.json has ${left === 1 ? 'a damaged entry' : `${left} damaged entries`} that may be "${name}", so its local record may not be removed. Fix or delete ${left === 1 ? 'it' : 'them'} in that file (in the Talos home), then run this again.`,
    )
  return left > 0
}

/**
 * The local record goes before the config entry and the secret: the bridge may be collecting this link right now, and it writes
 * neither once the record is gone (link-collect.ts). Undefined: the record could not be removed.
 */
function removeRecord(env: BridgeEnv, io: CliIO, name: string): boolean | undefined {
  try {
    const { removed, damaged } = removeLocal(env, io, name)
    return damaged ? undefined : removed
  } catch (e) {
    io.err(`talos-app: the local record of "${name}" was not removed (${(e as Error).message}).`)
    return undefined
  }
}

async function runPeer(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  http: () => Promise<RelayCalls>,
  deps: PeerCliDeps = {},
): Promise<number> {
  const [sub, ...rest] = args
  // a secret on the command line is in the shell history and the process list: refused wherever it appears
  if (args.some((a) => a.includes('whsec_')))
    return fail(
      io,
      'a secret never goes on the command line. Run "peer add <name> --url <url>" and paste it when asked.',
    )
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true, strict: true })
  } catch (e) {
    io.err(`talos-app: ${(e as Error).message}`)
    io.err(PEER_USAGE)
    return 2
  }
  const { positionals, values } = parsed
  if (values['inbox-only'] && sub !== 'remove') return fail(io, '--inbox-only belongs to "peer remove".')
  const given = positionals[0]
  const name = sub === 'link' || sub === 'accept' ? given : given?.toLowerCase()
  const needName = (): string | number => {
    if (positionals.length !== 1 || !name) {
      io.err(PEER_USAGE)
      return 2
    }
    if (!PeerName.safeParse(name).success)
      return fail(
        io,
        `"${name}" is not a name a linked agent can have: lower case letters, digits and hyphens, starting with a letter, and not a reserved word such as owner or agent.`,
      )
    if (given !== name) io.out(`Using the name "${name}" (names are lower case).`)
    return name
  }
  const secrets = async (): Promise<SecretStore> => {
    const store = deps.secrets ?? (await openSecretStore({ home: env.home }))
    // a keychain-wide store keeps this home's items under its own name (secrets/home-scope.ts), so any home may use it
    return peerScopedStore(store, env.home, { log: (m) => io.err(`talos-app: ${m}`) })
  }
  const config = () => new ConfigFile(paths(env.home).configJson, { log: { warn: (m) => io.err(`talos-app: ${m}`) } })

  const hasConfigPeer = (nm: string): boolean => {
    try {
      return config()
        .load()
        .peers.some((p) => p.name === nm)
    } catch {
      return true // no readable config: nothing to say about it
    }
  }

  switch (sub) {
    case 'link':
    case 'accept':
      return runLink(sub, positionals, values, linkEnvOf(env, io, http, deps, secrets, config), PEER_USAGE)
    case 'create': {
      const n = needName()
      if (typeof n === 'number') return n
      const cap = parseCap(values.cap)
      if (cap === 'bad' || values.url !== undefined || values['secret-file'] !== undefined) {
        io.err(PEER_USAGE)
        return 2
      }
      try {
        // an agent run writes the secret to its file before anything is made: a path that can't be written stops it here
        if (deps.agent) {
          try {
            checkPeerSecretPath(env.home, n)
          } catch (e) {
            return fail(io, (e as Error).message)
          }
        }
        const made = await (await http()).createPeer({ name: n, ...(cap ? { daily_cap: cap } : {}) })
        if (deps.agent) {
          // the file first, then the local record: a write that fails leaves no record, and the inbox on the relay is removed by `peer remove`
          const path = writeCreatedSecret(env, io, n, made.secret)
          if (typeof path === 'number') return path
          const kept = await keepInboundRecord(env, io, http, deps, n, made.conn_id, { kind: 'create', at: Date.now() })
          if (kept !== undefined) return kept
          io.out(`Made the inbox "${n}" on your relay. Its secret is in ${path} (it is not shown).`)
          io.out(`  url:    ${made.inbox_url}`)
          io.out(secretCarryLine(n, made.inbox_url))
        } else {
          const kept = await keepInboundRecord(env, io, http, deps, n, made.conn_id)
          if (kept !== undefined) return kept
          io.out(`Made the inbox "${n}" on your relay. It is shown once:`)
          io.out(`  url:    ${made.inbox_url}`)
          io.out(`  secret: ${made.secret}`)
          io.out(
            `Give both to the other Talos install and run there: talos-app peer add <the name it calls this one> --url ${made.inbox_url}`,
          )
        }
        if (!hasConfigPeer(n))
          io.out(
            `Note: there is no peer named "${n}" set up to send from here yet; both sides must use the same name for each other, so run: talos-app peer add ${n} --url <the other install's inbox url>`,
          )
        return 0
      } catch (e) {
        if (e instanceof RelayHttpError && e.status === 409)
          return fail(
            io,
            `there is already an inbox named "${n}" (or ${PEER_MAX} inboxes). Run "talos-app peer remove ${n} --inbox-only" first, or pick another name.`,
          )
        throw e
      }
    }
    case 'add': {
      const n = needName()
      if (typeof n === 'number') return n
      const cap = parseCap(values.cap)
      if (cap === 'bad' || !values.url) {
        io.err(PEER_USAGE)
        return 2
      }
      const file = config()
      const existing = file.load().peers.find((p) => p.name === n)
      const entry = PeerConfig.safeParse({
        name: n,
        url: values.url,
        daily_cap: cap ?? existing?.daily_cap ?? PEER_DAILY_CAP_DEFAULT,
        ...(existing?.fleet !== undefined && existing.url === values.url ? { fleet: existing.fleet } : {}),
      })
      if (!entry.success) return fail(io, 'the url must be an https address (the inbox url the other install printed).')
      const asked = await askFleetMove(io, deps, n, existing, entry.data.url)
      if (typeof asked === 'number') return asked
      if (asked === true) entry.data.fleet = true
      if (!existing && file.load().peers.length >= PEER_MAX)
        return fail(io, `this Talos already has ${PEER_MAX} linked agents.`)
      const secretFile = values['secret-file']
      let secret: string
      let fileId: FileId | undefined
      if (secretFile !== undefined) {
        try {
          const read = readSecretFile(secretFile)
          secret = read.secret
          fileId = read.id
        } catch (e) {
          return fail(io, `${(e as Error).message} Nothing was changed.`)
        }
      } else if (deps.agent) {
        return fail(
          io,
          'a secret is not read from the terminal when your agent runs this. Run "peer add <name> --url <url> --secret-file <file>" with the secret file the other install\'s "peer create" wrote.',
        )
      } else {
        const ask = 'Paste the secret the other install printed (it is not shown): '
        secret = (await (io.readSecret ? io.readSecret(ask) : io.prompt(ask))).trim()
      }
      if (!validPeerSecret(secret))
        return fail(io, 'that is not a secret (it starts with whsec_). Nothing was changed.')
      await (await secrets()).set(PEER_SECRET_SERVICE, peerSecretAccount(n), secret)
      file.update((c) => ({ ...c, peers: [...c.peers.filter((p) => p.name !== n), entry.data] }))
      withLedger(env, (l) => l.clearRevoked(n)) // linked again: sending is allowed once more
      if (secretFile !== undefined && fileId) deleteReadSecretFile(io, secretFile, fileId)
      io.out(
        `Linked "${n}" (${new URL(entry.data.url).host}), up to ${entry.data.daily_cap} messages a day. Your agent can message it now.`,
      )
      if (asked === true) io.out(keptFleetLine(n, entry.data.url))
      else if (asked === false) io.out(droppedFleetLine(n, entry.data.url))
      // messages queued for the old address are held, and the owner is asked in the app (peer/address-ask.ts)
      const held =
        existing && existing.url !== entry.data.url ? withLedger(env, (l) => l.waitingElsewhere(n, entry.data.url)) : 0
      if (held)
        io.out(
          `${held === 1 ? 'A message' : `${held} messages`} for "${n}" ${held === 1 ? 'was' : 'were'} waiting for the old address. ${held === 1 ? 'It is' : 'They are'} held until you say yes on the card in the app.`,
        )
      if (!readInboundPeers(env.home).some((p) => p.name === n))
        io.out(
          `Note: there is no inbox named "${n}" here yet; both sides must use the same name for each other, so run: talos-app peer create ${n}`,
        )
      return 0
    }
    case 'fleet':
      return runFleet(env, io, deps, positionals, values, config())
    case 'list': {
      if (positionals.length > 0 || values.cap || values.url) {
        io.err(PEER_USAGE)
        return 2
      }
      await listPeers(env, io, config().load().peers, await secrets(), await (await http()).listPeers())
      return 0
    }
    case 'remove': {
      const n = needName()
      if (typeof n === 'number') return n
      if (values['inbox-only']) return removeInboxOnly(env, io, http, n)
      const found: string[] = []
      let code = 0
      try {
        await (await http()).deletePeer(n)
        found.push('the inbox on your relay')
      } catch (e) {
        code = 1
        io.err(
          `talos-app: could not reach the relay to remove the inbox "${n}" (${e instanceof RelayHttpError ? `relay said ${e.status}` : (e as Error).message}). Run this again when it is reachable.`,
        )
      }
      const record = removeRecord(env, io, n)
      if (record === undefined) code = 1
      // then the config entry: a copy of a legacy secret needs a config entry, so nothing can bring the secret back after this
      try {
        const file = config()
        if (file.load().peers.some((p) => p.name === n)) {
          file.update((c) => ({ ...c, peers: c.peers.filter((p) => p.name !== n) }))
          found.push('the link in config.json')
        }
      } catch (e) {
        code = 1
        io.err(`talos-app: config.json was not changed (${(e as Error).message}).`)
      }
      try {
        await (await secrets()).delete(PEER_SECRET_SERVICE, peerSecretAccount(n))
        found.push('its secret')
      } catch (e) {
        code = 1
        io.err(`talos-app: could not delete the secret of "${n}" (${(e as Error).message}).`)
      }
      try {
        if (deletePeerSecretFile(env.home, n)) found.push('its secret file')
      } catch (e) {
        code = 1
        io.err(`talos-app: could not delete the secret file of "${n}" (${(e as Error).message}).`)
      }
      if (record) found.push('the local record')
      const lost = retireQueued(env, n)
      io.out(
        code === 0
          ? `Removed "${n}": nothing more is sent to it and nothing more is taken from it.`
          : `Removed what could be reached for "${n}".`,
      )
      if (lost > 0)
        io.out(`${lost} queued message${lost === 1 ? '' : 's'} to it ${lost === 1 ? 'was' : 'were'} cancelled.`)
      return code
    }
    case 'rotate': {
      const n = needName()
      if (typeof n === 'number') return n
      try {
        if (deps.agent) checkPeerSecretPath(env.home, n)
        const r = await (await http()).rotatePeer(n)
        const old = `The old secret keeps working for 24 hours. If the old one leaked, run "talos-app peer remove ${n} --inbox-only" and then "talos-app peer create ${n}" instead.`
        if (deps.agent) {
          let path: string
          try {
            path = writePeerSecretFile(env.home, n, r.secret)
          } catch (e) {
            return fail(
              io,
              `the inbox "${n}" was rotated on your relay but the new secret could not be written (${(e as Error).message}). Run "talos-app peer remove ${n} --inbox-only" and then "talos-app peer create ${n}" again.`,
            )
          }
          const rec = readInboundPeers(env.home).find((x) => x.name === n)
          if (rec) addInboundPeer(env.home, { ...rec, secret_file: { kind: 'rotate', at: Date.now() } })
          io.out(`A new secret for the inbox "${n}" is in ${path} (it is not shown).`)
          io.out(
            'The file is deleted on the first message that arrives after the old secret stops working (24 hours), or by "talos-app peer secret-forget".',
          )
          io.out(
            `Give that file to the other install: talos-app peer add <name> --url <the same inbox url> --secret-file <file>. ${old}`,
          )
        } else {
          io.out(`A new secret for the inbox "${n}". It is shown once:`)
          io.out(`  secret: ${r.secret}`)
          io.out(`Give it to the other install: talos-app peer add <name> --url <the same inbox url>. ${old}`)
        }
        return 0
      } catch (e) {
        if (e instanceof RelayHttpError && e.status === 404)
          return fail(io, `there is no inbox named "${n}" on your relay.`)
        throw e
      }
    }
    case 'secret-forget': {
      const n = needName()
      if (typeof n === 'number') return n
      try {
        io.out(
          deletePeerSecretFile(env.home, n)
            ? `Deleted the secret file for "${n}".`
            : `There was no secret file for "${n}" (nothing to delete).`,
        )
        return 0
      } catch (e) {
        return fail(io, `could not delete the secret file of "${n}" (${(e as Error).message}).`)
      }
    }
    default:
      io.err(PEER_USAGE)
      return sub === undefined || sub === 'help' ? 0 : 2
  }
}

/** After `peer add --secret-file` stored the secret: deletes the file, unless it is no longer the one that was read. */
function deleteReadSecretFile(io: CliIO, secretFile: string, fileId: FileId): void {
  try {
    if (deleteIfSame(secretFile, fileId) === 'changed')
      io.err(
        `talos-app: the secret is stored, but ${secretFile} is no longer the file that was read (it was replaced), so it was not deleted.`,
      )
  } catch (e) {
    io.err(
      `talos-app: the secret is stored, but ${secretFile} could not be deleted (${(e as Error).message}); delete it yourself.`,
    )
  }
}

/** Does this `peer add` move a fleet link to another address? */
const movesFleet = (existing: { url: string; fleet?: boolean } | undefined, url: string): boolean =>
  existing?.fleet === true && existing.url !== url

/**
 * Moving a fleet link sends the owner's fleet messages somewhere else, so the mark follows only when the owner at a terminal types the
 * new host. An agent is refused (an exit code). Otherwise: true keeps the mark, false moves the link without it, undefined is no
 * fleet link moving at all.
 */
async function askFleetMove(
  io: CliIO,
  deps: PeerCliDeps,
  n: string,
  existing: { url: string; fleet?: boolean } | undefined,
  url: string,
): Promise<number | boolean | undefined> {
  if (!existing || !movesFleet(existing, url)) return undefined
  if (byAgent(io, deps))
    return fail(
      io,
      `${n} is a fleet link; only you, at the computer, can move it: run talos-app peer add ${n} --url ${url} in your own terminal`,
    )
  const host = new URL(url).host
  io.out(`${n} is a fleet link. It will send to ${host} from now on (it sent to ${new URL(existing.url).host}).`)
  const answer = (
    await io.prompt('Keep it a fleet link? Type the new host to keep the mark, or press Enter to move it without: ')
  ).trim()
  return answer === host
}

const droppedFleetLine = (n: string, url: string): string =>
  `${n} now sends to ${new URL(url).host}; it is no longer a fleet link. Mark it again with talos-app peer fleet ${n} on`

const keptFleetLine = (n: string, url: string): string =>
  `kept the fleet mark on ${n} (it now sends to ${url}); run talos-app peer fleet ${n} off to drop it`

/** `peer fleet <name> on|off`: the owner's mark on one link, written by the same config writer as `peer add`. */
function runFleet(
  env: BridgeEnv,
  io: CliIO,
  deps: PeerCliDeps,
  positionals: string[],
  values: Record<string, unknown>,
  file: ConfigFile,
): number {
  if (byAgent(io, deps)) return fail(io, 'only you, at the computer, can mark a fleet link')
  const word = positionals[1]
  if (
    positionals.length !== 2 ||
    (word !== 'on' && word !== 'off') ||
    Object.values(values).some((v) => v !== undefined)
  ) {
    io.err(PEER_USAGE)
    return 2
  }
  const n = positionals[0]?.toLowerCase() ?? ''
  if (!PeerName.safeParse(n).success) return fail(io, `"${positionals[0]}" is not a name a linked agent can have.`)
  if (!file.load().peers.some((p) => p.name === n))
    return fail(io, `there is no linked agent "${n}" to mark. See: talos-app peer list`)
  file.update((c) => ({
    ...c,
    peers: c.peers.map((p) => {
      if (p.name !== n) return p
      const { fleet: _drop, ...plain } = p
      return word === 'on' ? { ...plain, fleet: true as const } : plain
    }),
  }))
  io.out(
    word === 'on'
      ? `Marked "${n}" as a fleet link: fleet messages may now go over it.`
      : `Took the fleet mark off "${n}": fleet messages no longer go over it.`,
  )
  io.out('Note: the other machine needs the same mark on its link to this one.')
  return 0
}

const linkEnvOf = (
  env: BridgeEnv,
  io: CliIO,
  http: () => Promise<RelayCalls>,
  deps: PeerCliDeps,
  secrets: () => Promise<SecretStore>,
  config: () => ConfigFile,
): LinkEnv => ({
  env,
  io,
  agent: deps.agent === true,
  http,
  secrets,
  config,
  clearRevoked: (n) => withLedger(env, (l) => l.clearRevoked(n)),
  deps: deps.link ?? {},
})

/** Runs `fn` on the peer ledger in this home's history, when there is one (a fresh home has nothing to clear). */
function withLedger<T = void>(env: BridgeEnv, fn: (l: PeerLedger) => T): T | undefined {
  const p = paths(env.home)
  if (!existsSync(p.historyDb)) return undefined
  const history = openHistory(p.historyDb)
  try {
    return fn(new PeerLedger(history.db))
  } finally {
    history.close()
  }
}

/** `peer list`: one line per name, from the config, the relay's inboxes, the secret store and today's ledger. */
async function listPeers(
  env: BridgeEnv,
  io: CliIO,
  cfg: ReturnType<ConfigFile['load']>['peers'],
  store: SecretStore,
  inbox: Awaited<ReturnType<RelayHttp['listPeers']>>,
): Promise<void> {
  const p = paths(env.home)
  let ledger: PeerLedger | undefined
  let history: ReturnType<typeof openHistory> | undefined
  if (existsSync(p.historyDb)) {
    history = openHistory(p.historyDb)
    ledger = new PeerLedger(history.db)
  }
  try {
    const names = [...new Set([...cfg.map((c) => c.name), ...inbox.map((r) => r.name)])].sort()
    if (names.length === 0) io.out('No linked agents. See: talos-app peer create')
    for (const nm of names) {
      const out = cfg.find((c) => c.name === nm)
      const inb = inbox.find((r) => r.name === nm)
      let has = 'no'
      if (out) {
        try {
          has = (await store.get(PEER_SECRET_SERVICE, peerSecretAccount(nm))) ? 'yes' : 'no'
        } catch {
          has = 'unreadable'
        }
      }
      const sent = out ? (ledger?.sentSince(nm, utcDayStart(Date.now())) ?? 0) : 0
      const row = `${nm}  sends to: ${out ? `${new URL(out.url).host}, cap ${out.daily_cap}/day, sent today ${sent}, secret ${has}, fleet: ${out.fleet === true ? 'yes' : 'no'}` : 'not set up (peer add)'}  |  inbox: ${inb ? `cap ${inb.daily_cap}/day, received today ${inb.received_today}` : 'none (peer create)'}`
      io.out(row)
      if (out && has === 'no') io.out(`  ${relinkLine(nm)}`)
    }
  } finally {
    history?.close()
  }
}
