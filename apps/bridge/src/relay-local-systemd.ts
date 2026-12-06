// The Linux and WSL half of `talos-app relay-local`: this machine's relay as a systemd --user service.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isTailnetName } from '@talos-app/protocol'
import {
  type Backend,
  type CtlResult,
  noControl,
  type RelayLocalDeps,
  type RelayUnitInput,
  readOr,
  runCtl,
  type SystemctlRunner,
} from './relay-local-core.ts'

export const UNIT_NAME = 'talos-relay-local.service'
export type SystemctlResult = CtlResult

export const runSystemctl: SystemctlRunner = (args) => runCtl(['systemctl', '--user', ...args])

/** On WSL without systemd as PID 1 a user unit cannot run; say so with the line that fixes it. */
export function wslSystemdProblem(procVersion: string, pid1: string): string | undefined {
  if (!/microsoft/i.test(procVersion) || pid1.trim() === 'systemd') return undefined
  return 'This WSL distro is not running systemd, so a service cannot start. Add these two lines to /etc/wsl.conf, then run wsl --shutdown from Windows and open the distro again:\n[boot]\nsystemd=true\nTailscale runs inside this distro too (the Windows Tailscale cannot publish this one).'
}

/** WorkingDirectory= and EnvironmentFile= take the path as written (systemd does not unquote them): only `%` is doubled. */
const bare = (label: string, v: string) => noControl(label, v).replaceAll('%', '%%')
/** `Environment="NAME=value"`: backslash and quote escaped, `%` doubled; `$` means nothing here. */
export const systemdEnvLine = (k: string, v: string) =>
  `Environment="${k}=${noControl(k, v).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
/** ExecStart words: quoted, with `%` and `$` (both expanded there) doubled. */
export const systemdWord = (label: string, v: string) =>
  `"${noControl(label, v).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`

export function relayUnit(i: RelayUnitInput): string {
  if (!isTailnetName(i.name)) throw new Error('the machine name is not a Tailscale name (<machine>.<tailnet>.ts.net)')
  return `[Unit]
Description=Talos relay (this machine's own, published over Tailscale)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${bare('relayDir', i.relayDir)}
# Keys (DATA_KEY, VAPID) live in this file, mode 600; never in the unit. A name set here wins over the unit's own, so
# install refuses a file that sets one of them.
EnvironmentFile=${bare('envFile', i.envFile)}
${systemdEnvLine('NODE_ENV', 'production')}
${systemdEnvLine('PORT', String(i.port))}
# The relay listens on loopback only: tailscale serve is the one way in, and the address it sees is the one serve appended
${systemdEnvLine('RELAY_BIND_HOST', '127.0.0.1')}
${systemdEnvLine('IGNORE_X_REAL_IP', '1')}
${systemdEnvLine('DATA_DIR', i.dataDir)}
${systemdEnvLine('TALOS_WEB_DIR', i.webDir)}
${systemdEnvLine('PUBLIC_ORIGIN', `https://${i.name}`)}
${systemdEnvLine('RP_ID', i.name)}
${systemdEnvLine('VAPID_SUBJECT', `https://${i.name}`)}
ExecStart=${systemdWord('node', i.node)} ${systemdWord('relay', join(i.relayDir, 'dist/index.js'))}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`
}

export function systemdBackend(deps: RelayLocalDeps): Backend {
  const path = join(deps.unitDir, UNIT_NAME)
  return {
    path,
    render: relayUnit,
    preflight: () => wslSystemdProblem(deps.procVersion(), deps.pid1()),
    async start(text) {
      mkdirSync(deps.unitDir, { recursive: true })
      writeFileSync(path, text)
      // always restart: a rerun after an update has the same unit text but new code
      for (const s of [['daemon-reload'], ['enable', '--now', UNIT_NAME], ['restart', UNIT_NAME]]) {
        const r = await deps.systemctl(s)
        if (r.code !== 0)
          return `systemctl --user ${s[0]} failed (exit ${r.code}); not publishing. See: journalctl --user -u ${UNIT_NAME}`
      }
      return undefined
    },
    installedPort() {
      const p = /^Environment="PORT=(\d+)"$/m.exec(readOr(path))?.[1]
      return p === undefined ? undefined : Number(p)
    },
    async status() {
      const unit = await deps.systemctl(['is-active', UNIT_NAME])
      return {
        lines: [`service: ${unit.stdout.trim() || (unit.code === 0 ? 'active' : 'not running')}`],
        ok: unit.code === 0,
      }
    },
    offTail: 'The service keeps running on loopback (systemctl --user stop talos-relay-local to stop it).',
    logHint: `journalctl --user -u ${UNIT_NAME}`,
  }
}
