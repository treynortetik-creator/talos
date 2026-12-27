import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { CLAUDE_CODE_MIN_VERSION, type MainStatus } from '@talos-app/protocol'
import { readInstallStatus } from './claude-install-status.ts'
import type { CliIO } from './cli-main.ts'
import { companyRule } from './company-rules.ts'
import type { BridgeEnv } from './config.ts'
import { readJsonFile } from './fsutil.ts'
import { readMcpEntry } from './mcp-config.ts'
import { accountReport, type ProbeQuery, probeAccount } from './readiness-account.ts'
import { olderVersion } from './sdk-thread/checks.ts'
import { readSdkDefault, sdkDesktopPath } from './sdk-thread/default-runtime.ts'
import { resolveOnPath } from './supervisor/cli.ts'
import { superviseHost } from './supervisor/host-platform.ts'
import { SUPERVISOR_FILES } from './supervisor/lock.ts'
import { isMacAppHome, readSupervisorConfig } from './supervisor/main-config.ts'
import { MAIN_CONNECTION_WARNING } from './supervisor/main-mcp-scope.ts'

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
export async function readReadiness(
  env: BridgeEnv,
  raw: NodeJS.ProcessEnv = process.env,
  query?: ProbeQuery,
  check = false,
) {
  return readLaunchReadiness(env, resolveClaudeLaunch(env, raw), query, check)
}

/**
 * Main's runtime on a new install that has no supervisor.json yet (the installer wrote config.json with `sdk_default` and nothing
 * else, since there is no relay): the owner's default says. Null when supervisor.json is there (a file that cannot be read still shows null) or when nothing was installed (no config.json).
 */
function runtimeBeforeSupervisorFile(env: BridgeEnv): 'cli' | 'sdk' | null {
  if (existsSync(join(env.home, 'supervisor.json')) || !existsSync(join(env.home, 'config.json'))) return null
  const desktop = isMacAppHome(env.home, env.userHome)
    ? sdkDesktopPath(env.home, env.userHome, superviseHost.platform as NodeJS.Platform)
    : undefined
  return readSdkDefault(desktop ? undefined : readJsonFile(join(env.home, 'config.json')), desktop) ? 'sdk' : 'cli'
}

export async function readLaunchReadiness(
  env: BridgeEnv,
  launch: ReturnType<typeof resolveClaudeLaunch>,
  query?: ProbeQuery,
  check = false,
) {
  const { path, main, launchEnv, lookup } = launch
  const claude = await versionFacts(launch)
  const status = readJsonFile<MainStatus>(join(env.home, SUPERVISOR_FILES.status))
  const account = path ? await probeAccount(path, launchEnv, query, main?.agentDir, check) : accountReport()
  // A company rule that would stop Talos comes before the account's own problem (a signed-out Claude is asked to sign in first)
  const rule =
    account.signedIn === false
      ? null
      : await companyRule({
          env: launchEnv,
          cwd: main?.agentDir ?? env.home,
          how:
            main?.runtime === 'cli'
              ? { via: 'folder', server: readMcpEntry(main.agentDir) as { command?: string } | undefined }
              : { via: 'inside' },
        })
  return {
    // `install` is the last `talos-app claude install` (null when there is none, or it is older than 30 minutes)
    claude: { ...claude, install: readInstallStatus(env.home) },
    account: rule ? { ...account, problem: rule } : account,
    ...(main?.runtime === 'sdk' && status?.phase === 'running' && status.note === MAIN_CONNECTION_WARNING
      ? { connectionWarning: MAIN_CONNECTION_WARNING }
      : {}),
    mainRuntime: main?.runtime ?? runtimeBeforeSupervisorFile(env),
    tmux: { found: resolveOnPath('tmux', lookup) !== null, optional: true },
  }
}

export async function cmdReady(args: string[], io: CliIO, env: BridgeEnv, raw: NodeJS.ProcessEnv) {
  parseArgs({ args, options: { json: { type: 'boolean' } }, strict: true })
  io.out(JSON.stringify(await readReadiness(env, raw, undefined, true)))
  return 0
}
