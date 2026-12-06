import { execFile } from 'node:child_process'
import { parseArgs, promisify } from 'node:util'
import { CLAUDE_CODE_MIN_VERSION } from '@talos-app/protocol'
import { readInstallStatus } from './claude-install-status.ts'
import type { CliIO } from './cli-main.ts'
import type { BridgeEnv } from './config.ts'
import { accountReport, type ProbeQuery, probeAccount } from './readiness-account.ts'
import { olderVersion } from './sdk-thread/checks.ts'
import { resolveOnPath } from './supervisor/cli.ts'
import { readSupervisorConfig } from './supervisor/main-config.ts'

async function installedVersion(path: string, env: NodeJS.ProcessEnv) {
  try {
    const { stdout } = await promisify(execFile)(path, ['--version'], {
      env,
      timeout: 20_000,
      killSignal: 'SIGKILL',
      maxBuffer: 16_384,
    })
    return /^v?(\d+\.\d+\.\d+)(?:\s|$)/.exec(stdout.trim())?.[1] ?? null
  } catch {
    return null
  }
}

/** Resolve Main’s configured executable and environment without launching Claude. */
export function resolveClaudeLaunch(env: BridgeEnv, raw: NodeJS.ProcessEnv) {
  const config = readSupervisorConfig(env.home, env.userHome)
  const main = 'error' in config ? undefined : config
  const launchEnv = { ...raw, ...main?.env }
  // the lookup is what Main's launch uses: the launch PATH, then the installer's own folder under the account's home
  const lookup = { PATH: launchEnv.PATH ?? '', HOME: env.userHome }
  const path = resolveOnPath(main?.claudePath ?? 'auto', lookup)
  return { path, main, launchEnv, lookup }
}

async function versionFacts({ path, launchEnv }: ReturnType<typeof resolveClaudeLaunch>) {
  const version = path ? await installedVersion(path, launchEnv) : null
  return {
    found: path !== null,
    version,
    minVersion: CLAUDE_CODE_MIN_VERSION,
    tooOld: version ? olderVersion(version, CLAUDE_CODE_MIN_VERSION) : null,
  }
}

export async function probeClaude(env: BridgeEnv, raw: NodeJS.ProcessEnv = process.env) {
  const launch = resolveClaudeLaunch(env, raw)
  return { ...launch, claude: await versionFacts(launch) }
}

/** A local snapshot for onboarding and doctor. A null measurement means the probe could not establish it. */
export async function readReadiness(env: BridgeEnv, raw: NodeJS.ProcessEnv = process.env, query?: ProbeQuery) {
  return readLaunchReadiness(env, resolveClaudeLaunch(env, raw), query)
}

export async function readLaunchReadiness(
  env: BridgeEnv,
  launch: ReturnType<typeof resolveClaudeLaunch>,
  query?: ProbeQuery,
) {
  const { path, main, launchEnv, lookup } = launch
  const claude = await versionFacts(launch)
  const account = path ? await probeAccount(path, launchEnv, query, main?.agentDir) : accountReport()
  return {
    // `install` is the last `talos-app claude install` (null when there is none, or it is older than 30 minutes)
    claude: { ...claude, install: readInstallStatus(env.home) },
    account,
    mainRuntime: main?.runtime ?? null,
    tmux: { found: resolveOnPath('tmux', lookup) !== null, optional: true },
  }
}

export async function cmdReady(args: string[], io: CliIO, env: BridgeEnv, raw: NodeJS.ProcessEnv) {
  parseArgs({ args, options: { json: { type: 'boolean' } }, strict: true })
  io.out(JSON.stringify(await readReadiness(env, raw)))
  return 0
}
