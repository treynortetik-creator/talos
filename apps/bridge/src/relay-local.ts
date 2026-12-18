// `talos-app relay-local unit|install|status|off`: this machine's own relay as a service (systemd --user on Linux and WSL,
// a launchd agent on a Mac), published to the owner's tailnet with `tailscale serve` (HTTPS on the machine's MagicDNS name).
// This file is the command and what both platforms share; the service files are in relay-local-systemd.ts and
// relay-local-launchd.ts, the env file and its keys in relay-local-core.ts.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CliIO } from './cli-main.ts'
import type { BridgeEnv } from './config.ts'
import {
  checkServeReady,
  publishServe,
  readRootHolder,
  relayIsPublic,
  runServeOff,
  runTailscale,
  SENTENCES,
  serveShowsPort,
} from './peer/tailscale-serve.ts'
import {
  type Backend,
  DEFAULT_PORT,
  defaultHealth,
  defaultIsLive,
  ensureEnvFile,
  newVapidKeys,
  parseEnvFile,
  parseFlags,
  type RelayLocalDeps,
  type RelayUnitInput,
  readOr,
  START_WAIT_MS,
  type SystemctlRunner,
  waitHealthy,
} from './relay-local-core.ts'
import { launchdBackend } from './relay-local-launchd.ts'
import {
  relayUnit,
  runSystemctl,
  type SystemctlResult,
  systemdBackend,
  UNIT_NAME,
  wslSystemdProblem,
} from './relay-local-systemd.ts'

export {
  DEFAULT_PORT,
  ensureEnvFile,
  newVapidKeys,
  parseEnvFile,
  type RelayLocalDeps,
  type RelayUnitInput,
  relayUnit,
  type SystemctlResult,
  type SystemctlRunner,
  UNIT_NAME,
  wslSystemdProblem,
}

/** The node program: TALOS_NODE, else a Homebrew Node 24 on a Mac (the relay needs it, and the PATH may name another), else PATH. */
function pickNode(): string {
  const fixed = [process.env.TALOS_NODE, '/opt/homebrew/opt/node@24/bin/node', '/usr/local/opt/node@24/bin/node']
  for (const c of fixed) if (c !== undefined && c !== '' && process.platform === 'darwin' && existsSync(c)) return c
  return Bun.which('node') ?? '/usr/bin/node'
}

function nodeMajor(node: string): number | undefined {
  const r = spawnSync(node, ['--version'], { encoding: 'utf8', timeout: 10_000 })
  const m = /^v(\d+)\./.exec(r.stdout ?? '')
  return m?.[1] === undefined ? undefined : Number(m[1])
}

export function defaultRelayLocalDeps(): RelayLocalDeps {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const mac = process.platform === 'darwin'
  return {
    tailscale: runTailscale,
    systemctl: runSystemctl,
    health: defaultHealth,
    isLive: defaultIsLive,
    node: mac ? pickNode() : (Bun.which('node') ?? '/usr/bin/node'),
    relayDir: join(root, 'apps/relay'),
    webDir: join(root, 'apps/web/dist'),
    unitDir: mac
      ? join(homedir(), 'Library/LaunchAgents')
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user'),
    logDir: join(homedir(), 'Library/Logs/Talos'),
    userHome: homedir(),
    platform: process.platform,
    uid: process.getuid?.() ?? 501,
    nodeMajor,
    procVersion: () => readOr('/proc/version'),
    pid1: () => readOr('/proc/1/comm'),
  }
}

/** `unsure`: the relay's handler may still be published (as against another app's, which is left alone on purpose). */
type Unpublished = { fail?: string; line: string; removed: boolean; unsure?: boolean }

/** What to do by hand when the relay's own handler may still be on the HTTPS port. */
const stillPublished = (port: number): string =>
  `:443 may still point at 127.0.0.1:${port}, and whatever listens on that port later would be on your tailnet. ` +
  "Run `tailscale serve status`; if the handler is the relay's, remove it with `tailscale serve --https=443 off` " +
  '(or `tailscale serve reset` if the relay is the only thing you publish).'

/** Removes our own handler from tailscale serve (never another app's). `line` is what happened, in a sentence. */
async function unpublish(deps: RelayLocalDeps, port: number): Promise<Unpublished> {
  const holder = await readRootHolder(deps.tailscale, port, deps.isLive, undefined, 'remove')
  if (holder === 'unreadable')
    return {
      fail: `Tailscale's serve settings could not be read, so nothing was changed. ${stillPublished(port)}`,
      line: '',
      removed: false,
      unsure: true,
    }
  if (holder === 'none')
    return { line: "Nothing is published on this machine's HTTPS port, so there is nothing to remove.", removed: false }
  // only our own handler is ever removed; a dead one is somebody else's stopped app, and is left as it is
  if (holder !== 'ours')
    return {
      fail: "The handler on this machine's HTTPS port is not the relay's, so it is left alone.",
      line: '',
      removed: false,
    }
  const r = await runServeOff(deps.tailscale)
  if (!r.ok && r.kind !== 'no-existing-handler')
    return { fail: `${r.why} ${stillPublished(port)}`, line: '', removed: false, unsure: true }
  return { line: 'The relay is no longer published.', removed: true }
}

export async function cmdRelayLocal(
  env: BridgeEnv,
  args: string[],
  io: CliIO,
  deps: RelayLocalDeps = defaultRelayLocalDeps(),
): Promise<number> {
  const sub = args[0]
  const f = parseFlags(args)
  if (f.bad !== undefined) {
    io.err(`talos-app: ${f.bad}`)
    return 2
  }
  if (f.name !== undefined && sub !== 'unit') {
    io.err('talos-app: --name is only for `relay-local unit` (install and off take the name from Tailscale)')
    return 2
  }
  const fail = (why: string) => {
    io.err(`talos-app: ${why}`)
    return 1
  }
  const mac = deps.platform === 'darwin'
  const be: Backend = mac ? launchdBackend(deps) : systemdBackend(deps)
  const dir = join(env.home, 'relay-local')
  const envFile = join(dir, 'relay.env')
  const dataDir = join(dir, 'data')
  const unitFor = (name: string, port: number) =>
    be.render({ node: deps.node, relayDir: deps.relayDir, webDir: deps.webDir, dataDir, envFile, port, name })
  /** The port the installed service uses, unless --port says otherwise. */
  const portOf = (): number => {
    const inUnit = be.installedPort()
    return f.port !== DEFAULT_PORT || inUnit === undefined ? f.port : inUnit
  }

  if (sub === 'unit') {
    let name = f.name
    if (name === undefined) {
      const ready = await checkServeReady(deps.tailscale)
      if (!ready.ok) return fail(`${ready.why} (or give this machine's name with --name <machine>.<tailnet>.ts.net)`)
      name = ready.name
    }
    try {
      io.out(unitFor(name, f.port))
    } catch (e) {
      return fail((e as Error).message)
    }
    return 0
  }

  if (sub === 'install') {
    const pre = be.preflight()
    if (pre !== undefined) return fail(pre)
    // everything that can be refused is checked before anything is written or started
    const missing = [
      [deps.node, 'the node program'],
      [
        join(deps.relayDir, 'dist/index.js'),
        'the built relay (apps/relay/dist/index.js; build it with pnpm --filter @talos-app/relay build)',
      ],
      [deps.webDir, 'the built web app (apps/web/dist; build it with pnpm --filter @talos-app/web build)'],
    ].find(([p]) => !existsSync(p as string))
    if (missing !== undefined) return fail(`${missing[1]} is missing (${missing[0]}), so the relay cannot run here.`)
    const ready = await checkServeReady(deps.tailscale)
    if (!ready.ok) return fail(ready.why)
    const root = await readRootHolder(deps.tailscale, f.port, deps.isLive, undefined, 'publish', ready.name)
    // refuse here, on this one read: publishServe reads again, and could publish before the service exists
    if (root === 'public-funnel' || root === 'public-relay') return fail(SENTENCES[root])
    if (root === 'other') return fail(SENTENCES['serve-busy'])
    if (root === 'unreadable') return fail(SENTENCES['serve-unreadable'])
    let unit: string
    try {
      unit = unitFor(ready.name, f.port)
      mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      ensureEnvFile(envFile, { dataDir })
    } catch (e) {
      return fail((e as Error).message)
    }
    const started = await be.start(unit, { port: f.port, restart: f.restart, io })
    if (started !== undefined) return fail(started)
    // "started" is not "running": wait for the relay itself to answer before opening it to the tailnet
    if (!(await waitHealthy(deps, f.port, io)))
      return fail(
        `the relay did not answer on 127.0.0.1:${f.port} within ${START_WAIT_MS / 1000} seconds; not publishing. See: ${be.logHint}`,
      )
    const served = await publishServe(deps.tailscale, f.port, ready.name, deps.isLive)
    if (!served.ok) return fail(served.why)
    io.out(`The relay runs on this machine and is published at https://${ready.name}`)
    io.out(`It runs from ${be.path}; data and keys are in ${dir}.`)
    io.out('Use that name for the peer links. It is reachable only from your own tailnet.')
    return 0
  }

  if (sub === 'off') {
    const no = be.refused?.()
    if (no !== undefined) return fail(no)
    const un = await unpublish(deps, portOf())
    if (be.stop === undefined) {
      if (un.fail !== undefined) return fail(un.fail)
      io.out(un.removed ? `${un.line} ${be.offTail ?? ''}`.trim() : un.line)
      return 0
    }
    // on a Mac `off` also stops the service; a handler that could not be removed does not keep it running, but it is exit 1
    io.out(un.fail !== undefined ? `Not unpublished: ${un.fail}` : un.line)
    const s = await be.stop(dataDir, envFile)
    for (const l of s.lines) io.out(l)
    if (s.fail !== undefined) return fail(s.fail)
    return un.unsure === true && un.fail !== undefined ? fail(un.fail) : 0
  }

  if (sub === 'status') {
    const port = portOf()
    const svc = await be.status()
    for (const l of svc.lines) io.out(l)
    io.out(`healthz on 127.0.0.1:${port}: ${(await deps.health(port)) ? 'ok' : 'no answer'}`)
    const ready = await checkServeReady(deps.tailscale)
    const sv = await deps.tailscale(['serve', 'status', '--json'], 3500)
    const shown = ready.ok && sv.code === 0 && serveShowsPort(sv.stdout, port, ready.name)
    io.out(`published by tailscale serve: ${shown ? 'yes' : 'no'}`)
    if (shown && relayIsPublic(sv.stdout, port, ready.name)) io.out(SENTENCES['public-relay'])
    io.out(ready.ok ? `name: https://${ready.name}` : `name: unknown (${ready.why})`)
    return svc.ok ? 0 : 1
  }

  io.err(
    'usage: talos-app relay-local unit|install|off|status [--port N] [--restart (Mac)] [--name <machine>.<tailnet>.ts.net (unit only)]',
  )
  return 2
}
