// The supervisor's own sign-in, wired to Main and the thread sessions (signin.ts has the flow; cli.ts calls this once).

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { WorkerEntryT } from '@talos-app/protocol'
import { claudeConfigDir } from '../claude-dir.ts'
import { appSupportDir } from '../guards/rules.ts'
import { probeAccount } from '../readiness-account.ts'
import type { MainSupervisor } from './main.ts'
import type { MainRuntime } from './main-runtime.ts'
import type { MainSignInLook } from './main-sign-in-need.ts'
import { bunLoginPty, claudeAuthStatus, type LoginPty, SignInDriver } from './signin.ts'
import { appTakesSignInCode, ownerActiveAt } from './signin-desk.ts'

const realProbe = async (claude: string, env: Record<string, string>) => (await probeAccount(claude, env)).signedIn

/** mtime and size of `<CLAUDE_CONFIG_DIR or ~/.claude>/.credentials.json` ('' when it is not there). Never its contents. */
export function credentialsStamp(env: Record<string, string>): string {
  try {
    const st = statSync(join(claudeConfigDir(env.HOME ?? '/', env.CLAUDE_CONFIG_DIR || undefined), '.credentials.json'))
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return ''
  }
}

export const KEYCHAIN_SERVICE = 'Claude Code-credentials'
/**
 * The item's name for this environment: with CLAUDE_CONFIG_DIR set (even to ~/.claude itself) Claude Code adds the first 8 hex digits of
 * that text's sha256, so each config folder has a login of its own. The plain item would then be another login, whose date never moves.
 */
export const keychainService = (env: Record<string, string>): string => {
  const dir = env.CLAUDE_CONFIG_DIR
  return dir
    ? `${KEYCHAIN_SERVICE}-${createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8)}`
    : KEYCHAIN_SERVICE
}
export type KeychainRun = (
  file: string,
  args: string[],
  opts: { timeout: number },
) => Promise<{ code: number; stdout: string }>

const realKeychainRun: KeychainRun = (file, args, opts) =>
  new Promise((resolve) => {
    // execFile, no shell; stderr is never read
    execFile(file, args, { timeout: opts.timeout, maxBuffer: 65_536, encoding: 'utf8' }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, stdout: typeof stdout === 'string' ? stdout : '' })
    })
  })

/**
 * The Mac: the modification date of the keychain item Claude Code keeps its login in (in the attributes the `security` tool prints:
 * `"mdat"<timedate>=0x3230...5A00  "20261222000000Z\000"`, the bytes in hex first because the date ends in a NUL). Never `-g` or `-w`: those read the secret. Only stdout is read, and nothing it printed is kept or logged.
 * null: the item is missing, the command failed or timed out, or no date was in the output (the exit code is then the proof).
 * `missing`: what a missing item reads as instead (`security` exits 44), for a caller that must see it appear.
 */
export async function keychainStamp(
  run: KeychainRun = realKeychainRun,
  missing: string | null = null,
  service: string = KEYCHAIN_SERVICE,
): Promise<string | null> {
  try {
    const r = await run('/usr/bin/security', ['find-generic-password', '-s', service], { timeout: 5_000 })
    if (r.code !== 0) return r.code === 44 ? missing : null
    return /"mdat"<timedate>=(?:0x[0-9A-F]+\s+)?"([^"\\]+)/.exec(r.stdout)?.[1] ?? null
  } catch {
    return null
  }
}

/** The stamp of where Claude keeps its login: the Mac's keychain item date, elsewhere the credentials file's time and size. */
const loginStamp = (env: () => Record<string, string>) =>
  process.platform === 'darwin' ? keychainStamp(undefined, null, keychainService(env())) : credentialsStamp(env())

/** What Main's sign-in flag asks (main-sign-in-need.ts), with the environment Main runs in. */
export function mainSignInLook(
  /** null: not read yet, so nothing is judged. */
  env: () => Record<string, string> | null,
  claude: (env: Record<string, string>) => string | null,
  /** Test seam: the `security` run; given, the keychain is read on any platform. */
  keychain?: KeychainRun,
): MainSignInLook {
  return {
    stamp: () => {
      // a missing keychain item is '' like Linux's missing file: the sign-in that creates it is a change (after a logout)
      const e = env()
      if (!e) return null
      if (keychain || process.platform === 'darwin') return keychainStamp(keychain, '', keychainService(e))
      return credentialsStamp(e)
    },
    signedIn: async () => {
      const e = env()
      const path = e && claude(e)
      return e && path ? realProbe(path, e) : null
    },
  }
}

/**
 * Somebody is still in the Mac app's setup: its marker is there and the owner has not closed it (FirstHello.swift `setup-in-progress`,
 * `setup-dismissed`). Setup has a sign-in step of its own, so the supervisor starts none beside it; who closed setup gets the phone card.
 */
export function macInSetup(userHome: string): boolean {
  const app = appSupportDir(userHome)
  return existsSync(join(app, 'setup-in-progress')) && !existsSync(join(app, 'setup-dismissed'))
}

export function signInDriverFor(a: {
  env: () => Record<string, string>
  claude: (env: Record<string, string>) => string | null
  main: Pick<MainSupervisor, 'signedOut' | 'status' | 'stop' | 'start'> &
    Partial<Pick<MainRuntime, 'restartAfterSignIn' | 'renewSignIn' | 'oldLoginFailed'>>
  stoppedFlag: string
  /** Main's runtime, read each time. On 'sdk' the account probe says who is signed out; on 'cli' the pane's screen does. */
  runtime?: () => 'cli' | 'sdk' | null
  /** The no-call account probe: true signed in, false signed out, null unknown (default: readiness-account.ts). */
  /** Test seam: the login process (default: `claude auth login` on a pty of its own, signin.ts bunLoginPty: no tmux pane). */
  login?: (claude: string, env: Record<string, string>) => LoginPty
  /** Test seam: the credentials stamp (default: the credentials file under Claude's config folder; on a Mac the keychain item's modification date). */
  tokenStamp?: () => string | null | Promise<string | null>
  probe?: (claude: string, env: Record<string, string>) => Promise<boolean | null>
  threads: () => { id: string }[] | null
  workers: {
    entry(id: string): WorkerEntryT | undefined
    restart(id: string): Promise<void | 'busy'>
    /** The owner closed or stopped it since it asked for the sign-in (sdk-wiring.ts closedForSignIn). */
    closed?(id: string): boolean
  }
  audit: (event: string, fields?: Record<string, string>) => void
  /** The Talos home: without a given `startLogins`, a login starts only while its signin-app.json says a phone can take the code. */
  home: string
  startLogins?: boolean | (() => boolean)
  /** The owner's home folder, where the Mac app's setup markers are. */
  userHome?: string
  /** Test seam: the driver's clock (ms). */
  now?: () => number
  /** The whole sign-in gets this long (default 15 minutes). */
  limitMs?: number
}): SignInDriver {
  const sdk = () => a.runtime?.() === 'sdk'
  const probe = a.probe ?? realProbe
  const probeNow = async (): Promise<boolean | null> => {
    const env = a.env()
    const claude = a.claude(env)
    return claude ? probe(claude, env) : null
  }
  const stamp = a.tokenStamp ?? (() => loginStamp(a.env))
  return new SignInDriver({
    tokenStamp: stamp,
    spawn: () => {
      const env = a.env()
      const claude = a.claude(env)
      if (!claude) throw new Error('no claude')
      return (a.login ?? bunLoginPty)(claude, env)
    },
    status: async () => {
      const env = a.env()
      const claude = a.claude(env)
      if (sdk()) {
        // the SDK's account answer, not a call to the CLI's status command
        const seen = await probeNow()
        return seen === null ? 'unknown' : seen ? 'in' : 'out'
      }
      return claude ? claudeAuthStatus(claude, env) : 'unknown'
    },
    ...(a.runtime ? { sdkAccount: () => (sdk() ? probeNow() : Promise.resolve(null)) } : {}),
    signedOut: () => a.main.signedOut(),
    accountUnread: () => a.main.status().accountUnread === true,
    // the thread sessions whose pane waits on a sign-in prompt
    signedOutThreads: () =>
      (a.threads() ?? []).filter((t) => a.workers.entry(t.id)?.needs_you?.kind === 'sign in').map((t) => t.id),
    ownerStopped: () => existsSync(a.stoppedFlag),
    ownerActiveAt: () => ownerActiveAt(a.home),
    oldLoginFailed: () => a.main.oldLoginFailed?.() === true,
    renewMain: async () => a.main.renewSignIn?.(),
    // Main starts again quietly (the owner is not told it stopped)
    restartMain: async () => {
      if (await a.main.restartAfterSignIn?.()) return
      if (a.main.status().phase !== 'stopped') await a.main.stop({ quiet: true })
      if (!existsSync(a.stoppedFlag)) await a.main.start()
    },
    restartThread: (id) => a.workers.restart(id),
    ...(a.workers.closed ? { threadClosed: (id: string) => a.workers.closed?.(id) === true } : {}),
    audit: a.audit,
    // the owner sees the thread line and the tray's `main=signin`; this records why no restart followed
    tell: (what) => a.audit(what),
    startLogins: a.startLogins ?? (() => appTakesSignInCode(a.home) && !macInSetup(a.userHome ?? homedir())),
    ...(a.now ? { now: a.now } : {}),
    ...(a.limitMs !== undefined ? { limitMs: a.limitMs } : {}),
  })
}
