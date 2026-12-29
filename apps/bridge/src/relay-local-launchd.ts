// The Mac half of `talos-app relay-local`: this machine's relay as a launchd agent in the user's GUI domain. Same shape as the
// systemd unit: loopback only, the keys stay in relay.env (mode 600) and are read by node itself (--env-file), never written into
// the plist. Every path in it is absolute, so nothing depends on the agent's PATH.
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isTailnetName } from '@talos-app/protocol'
import type { CliIO } from './cli-main.ts'
import { notOwnHome, notOwnHomeLine, passwdHome } from './own-home.ts'
import {
  type Backend,
  BOOTOUT_UNDER_WAY,
  type LaunchctlRunner,
  noControl,
  type RelayLocalDeps,
  type RelayUnitInput,
  readOr,
  runCtl,
  writeAtomic,
} from './relay-local-core.ts'

export const LABEL = 'com.talos.relay-local'
export const PLIST_NAME = `${LABEL}.plist`
export const runLaunchctl: LaunchctlRunner = (args) => runCtl(['launchctl', ...args])

/** How long to wait for the old relay to go after a bootout: longer than the relay's own 10 s shutdown drain. */
export const GONE_WAIT_MS = 15_000

/** The relay is not running; the one command that loads it. */
const notLoaded = (path: string, target: string): string =>
  `The LaunchAgent is NOT loaded, so the relay is not running. Load it with: launchctl bootstrap ${target} ${path}`

/** The Node the relay needs (24 or newer). */
export const MIN_NODE_MAJOR = 24

export const xml = (label: string, v: string): string =>
  noControl(label, v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
export const abs = (label: string, v: string): string => {
  if (!isAbsolute(v)) throw new Error(`${label} is not an absolute path (${v}); launchd does not search PATH`)
  return xml(label, v)
}
export const str = (label: string, v: string, ind = 4) => `${' '.repeat(ind)}<string>${xml(label, v)}</string>`

export function relayPlist(i: RelayUnitInput): string {
  if (!isTailnetName(i.name)) throw new Error('the machine name is not a Tailscale name (<machine>.<tailnet>.ts.net)')
  if (i.logDir === undefined) throw new Error('logDir is missing')
  const env: Array<[string, string]> = [
    ['NODE_ENV', 'production'],
    ['PORT', String(i.port)],
    // loopback only: tailscale serve is the one way in, and the address it sees is the one serve appended
    ['RELAY_BIND_HOST', '127.0.0.1'],
    ['IGNORE_X_REAL_IP', '1'],
    ['DATA_DIR', i.dataDir],
    ['TALOS_WEB_DIR', i.webDir],
    ['PUBLIC_ORIGIN', `https://${i.name}`],
    ['RP_ID', i.name],
    ['VAPID_SUBJECT', `https://${i.name}`],
  ]
  // the paths are checked first, so a relative one names itself
  const node = abs('node', i.node)
  const relay = abs('relay', join(i.relayDir, 'dist/index.js'))
  const envFile = abs('envFile', i.envFile)
  const work = abs('relayDir', i.relayDir)
  abs('dataDir', i.dataDir)
  abs('webDir', i.webDir)
  const logs = abs('logDir', i.logDir)
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <!-- Keys (DATA_KEY, VAPID) live in relay.env, mode 600, and node reads them from there: never in this file. A name set in
       the file loses to the one below, so install refuses a relay.env that sets one of them. -->
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>--env-file=${envFile}</string>
    <string>${relay}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${work}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${k}</key>\n${str(k, v)}`).join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${logs}/relay-local.out.log</string>
  <key>StandardErrorPath</key>
  <string>${logs}/relay-local.err.log</string>
</dict>
</plist>
`
}

/** `label`: the Mac app's own server (own-server.ts) is started and stopped the same way under its own name. */
export function launchdBackend(deps: RelayLocalDeps, label = LABEL): Backend {
  const path = join(deps.unitDir, `${label}.plist`)
  // the real launchctl changes a login session only for the passwd user's own home (#2077's class); a test injects its own
  const refused = () =>
    !deps.launchctl && notOwnHome(deps.userHome ?? homedir(), deps.realHome ?? passwdHome() ?? '')
      ? notOwnHomeLine('talos-app relay-local', deps.userHome ?? homedir())
      : undefined
  const ctl = deps.launchctl ?? deps.realLaunchctl ?? runLaunchctl
  const target = `gui/${deps.uid ?? process.getuid?.() ?? 501}`
  const svc = `${target}/${label}`
  const isLoaded = async () => (await ctl(['print', svc])).code === 0
  const fail = (what: string, code: number | null) => `launchctl ${what} failed (exit ${code})`
  const logs = deps.logDir ?? join(deps.userHome ?? homedir(), 'Library/Logs/Talos')
  /** After a bootout: true once launchd no longer lists the service and nothing listens on the old or new port. */
  const waitGone = async (io: CliIO, ports: Array<number | undefined>): Promise<boolean> => {
    const until = io.now() + GONE_WAIT_MS
    for (;;) {
      let busy = await isLoaded()
      for (const p of ports) if (!busy && p !== undefined && (await deps.isLive(p))) busy = true
      if (!busy) return true
      if (io.now() >= until) return false
      await io.sleep(500)
    }
  }
  // `backend` is the object below: installedPort is read from it before the plist is replaced
  const backend: Backend = {
    path,
    render: (i) => relayPlist({ ...i, logDir: logs }),
    refused,
    preflight() {
      const no = refused()
      if (no !== undefined) return no
      const major = (deps.nodeMajor ?? (() => undefined))(deps.node)
      if (major !== undefined && major < MIN_NODE_MAJOR)
        return `The node program (${deps.node}) is version ${major}; the relay needs ${MIN_NODE_MAJOR} or newer. Install Node ${MIN_NODE_MAJOR} and run this again.`
      return undefined
    },
    async start(text, o) {
      const no = refused()
      if (no !== undefined) return no
      const loaded = await isLoaded()
      const same = readOr(path) === text
      mkdirSync(deps.unitDir, { recursive: true })
      mkdirSync(logs, { recursive: true })
      if (loaded && !same) {
        // a different plist: the old one must go first, or launchd keeps running the old definition. The new file is written
        // only after the bootout worked, so a failed bootout leaves the old file and the next run sees the difference again.
        const oldPort = backend.installedPort()
        const r = await ctl(['bootout', svc])
        if (r.code !== 0) return `${fail('bootout', r.code)}; not publishing. The old definition is still loaded.`
        // the relay drains for up to 10 s after SIGTERM: wait until launchd has dropped it and its port is free
        const gone = await waitGone(o.io, [oldPort, o.port])
        writeAtomic(path, text, 0o644)
        if (!gone)
          return `the old relay was still shutting down after ${GONE_WAIT_MS / 1000} seconds. ${notLoaded(path, target)}`
      } else if (!same) writeAtomic(path, text, 0o644)
      else chmodSync(path, 0o644)
      if (!loaded || !same) {
        let r = await ctl(['bootstrap', target, path])
        // bootout is asynchronous: the label can still be tearing down for a moment
        for (let n = 0; r.code !== 0 && n < 3; n++) {
          await o.io.sleep(500)
          r = await ctl(['bootstrap', target, path])
        }
        if (r.code !== 0)
          return `${fail('bootstrap', r.code)}; not publishing. ${notLoaded(path, target)} See ${deps.logDir ?? 'the Talos logs'}`
        return undefined
      }
      // loaded with the same plist: leave it alone unless asked, or it is not answering
      if (o.restart || !(await deps.health(o.port))) {
        const r = await ctl(['kickstart', '-k', svc])
        if (r.code !== 0) return `${fail('kickstart', r.code)}; not publishing.`
      }
      return undefined
    },
    installedPort() {
      const p = /<key>PORT<\/key>\s*<string>(\d+)<\/string>/.exec(readOr(path))?.[1]
      return p === undefined ? undefined : Number(p)
    },
    async status() {
      const r = await ctl(['print', svc])
      if (r.code !== 0) return { lines: ['service: not loaded (no LaunchAgent is running the relay)'], ok: false }
      const pid = /^\s*pid = (\d+)/m.exec(r.stdout)?.[1]
      return { lines: [`service: loaded, ${pid === undefined ? 'no process running' : `pid ${pid}`}`], ok: true }
    },
    async stop(dataDir, envFile) {
      const no = refused()
      if (no !== undefined) return { lines: [], fail: no }
      if (await isLoaded()) {
        const r = await ctl(['bootout', svc])
        if (r.code !== 0 && r.code !== BOOTOUT_UNDER_WAY)
          return { lines: [], fail: `${fail('bootout', r.code)}; the LaunchAgent was left as it is.` }
      }
      rmSync(path, { force: true })
      return {
        lines: [
          'The relay service is stopped and its LaunchAgent is removed.',
          `Kept: the relay's data (${dataDir}) and its keys (${envFile}). Run install again to start it with the same data.`,
        ],
      }
    },
    logHint: `${deps.logDir ?? '~/Library/Logs/Talos'}/relay-local.err.log`,
  }
  return backend
}
