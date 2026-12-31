// Main on a Mac, on the SDK: the same host facts a thread gets (sdk-mac-host.ts, sdk-thread/host-gate.ts), read the same way and from the
// same files, and nothing built here. Reads `<home>/sdk-host/`: the login environment (login-env.json), the seal (seal-ok), the app's
// sandbox profile of the agent folder (sandbox/<hash>.json, asked for through sdk-host-requests/) and the app's reason for a hold (why/).
// A start that has any of them missing or refused is a hold with the app's own words, never a start without.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { writeFileAtomic } from '../fsutil.ts'
import { readOsSandboxSwitch } from '../guards/os-sandbox.ts'
import { applyProfile, folderSandbox, type MacGateDeps, macGate } from '../sdk-thread/host-gate.ts'
import { buildMacSdkHost } from './sdk-mac-host.ts'

/** Main's own settings with the app's block in them (written here, never in sdk-host/, which the app alone writes). */
export const MAIN_SDK_SETTINGS_FILE = join('run', 'main-sdk-settings.json')
/** A start that waits for the app asks again after this many seconds (host-gate.ts GATE_RETRY_MS). */
export const MAIN_HOLD_RETRY_S = 2

export type MacMainHost = {
  /** The app and helper both read main.sdk_recovery from desktop.json. */
  recovery?: () => boolean
  /** The login environment the app wrote, or null (the app has not written it, or it is not readable). */
  loginEnv: () => Record<string, string> | null
  /** Why Main's SDK start waits, in the app's words where it left them; null: go on. Asks the app for the folder's profile. */
  hold: (agentDir: string) => string | null
  /**
   * The query options with the app's profile in force: Main's settings copied to `run/main-sdk-settings.json` in the bridge's home with the
   * app's `sandbox` and `env` merged in, the options pointing at that file, and the session running in the folder's real path.
   */
  prepare: (options: Options, agentDir: string, bridgeHome: string) => { options: Options } | { reason: string }
}

export function macMainHost(d: {
  /** The supervisor's Talos home (where sdk-host/ is). */
  home: string
  audit: (event: string, fields?: Record<string, string>) => void
  now?: () => number
  /** Test seam over the gate's reads and writes. */
  gate?: Partial<Pick<MacGateDeps, 'readFile' | 'resolveDir' | 'request' | 'writeFile'>>
  osSandboxOn?: () => boolean
}): MacMainHost {
  const refuse = () => {
    throw new Error('Main uses no plan or post')
  }
  const facts = buildMacSdkHost({
    home: d.home,
    claudePath: () => null,
    plan: refuse,
    post: refuse,
    audit: d.audit,
    ...(d.now ? { now: d.now } : {}),
  })
  const gateDeps: MacGateDeps = {
    home: d.home,
    sealOk: () => facts.sealOk(),
    osSandboxOn: d.osSandboxOn ?? (() => readOsSandboxSwitch(d.home)),
    loginEnv: () => facts.loginEnv(),
    ...d.gate,
  }
  const gate = macGate(gateDeps)
  return {
    loginEnv: () => facts.loginEnv(),
    hold: (agentDir) => {
      if (!facts.sealOk()) return gate.sealWhy()
      if (facts.loginEnv() === null) return 'the app has not given Main its login environment yet'
      const r = folderSandbox(gateDeps, agentDir)
      return r.state === 'ok' ? null : r.reason
    },
    prepare: (options, agentDir, bridgeHome) => {
      const r = folderSandbox(gateDeps, agentDir)
      if (r.state !== 'ok') return { reason: r.reason }
      const given = typeof options.settings === 'string' ? options.settings : undefined
      let base: string
      try {
        base =
          given === undefined
            ? '{}'
            : given.trimStart().startsWith('{')
              ? given
              : readFileSync(resolve(agentDir, given), 'utf8')
      } catch {
        return { reason: 'Main’s settings cannot be read, so Main does not start' }
      }
      const file = join(bridgeHome, MAIN_SDK_SETTINGS_FILE)
      try {
        ;(d.gate?.writeFile ?? ((f, t) => writeFileAtomic(f, t, 0o600)))(file, base)
      } catch {
        return { reason: 'Main’s settings cannot be written, so Main does not start' }
      }
      const w = applyProfile(gateDeps, file, r)
      if ('reason' in w) return { reason: w.reason }
      return { options: { ...options, settings: file, cwd: r.real } }
    },
  }
}
