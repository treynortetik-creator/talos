// The permission limit of a fleet job. A TASK carries the mode its caller's session runs in (`mode_limit`); the machine that receives
// it runs the job at the narrower of that and its own, and never wider. This is a permission boundary, so a mode that cannot be
// read, named or ranked is never guessed at: the sender sends no TASK (fleet.ts) and the receiver refuses one.
//
// The local ceiling comes from Main's launch policy. fleet-session.ts reads the active query independently.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AgentConfigT, FLEET_MODES, FleetMode, type FleetModeT } from '@talos-app/protocol'
import { mainClaudeDir } from '../claude-dir.ts'
import type { BridgeContext } from '../context.ts'
import { guardsFile, mainLaunchPath } from '../guards/main-launch.ts'
import { isMacAppHome, macMainArgs } from '../supervisor/mac-main.ts'
import { bypassRuledOut, mainMode } from '../supervisor/main-mode.ts'
import {
  incomparable,
  lastFlagValue,
  mainSettings,
  managedSettings,
  managedSettingsDir,
  modeOf,
  settingSources,
} from '../supervisor/worker-policy.ts'

/** How wide a mode is, bypassPermissions at the top. plan and dontAsk share the bottom rank but are not comparable (`incomparable`). */
const RANK: Record<FleetModeT, number> = {
  plan: 0,
  dontAsk: 0,
  default: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
}

/** The narrowest of the modes: what two that cannot be ranked against each other come to. */
export const NARROWEST_FLEET_MODE: FleetModeT = FLEET_MODES[0]

/** A value read as a fleet mode: only one of the six names, as written (no alias, no case folding), else undefined. */
export const parseFleetMode = (v: unknown): FleetModeT | undefined => {
  const r = FleetMode.safeParse(v)
  return r.success ? r.data : undefined
}

/** The narrower of two modes, never wider than either (equal ranks: the first one named; plan against dontAsk: plan, the narrowest). */
export const narrower = (a: FleetModeT, b: FleetModeT): FleetModeT =>
  incomparable(a, b) ? NARROWEST_FLEET_MODE : RANK[b] < RANK[a] ? b : a

/** True when `a` is strictly narrower than `b`. */
export const isNarrower = (a: FleetModeT, b: FleetModeT): boolean => RANK[a] < RANK[b]

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

/**
 * Main's launch arguments as the supervisor's launch makes them from the owner's (guards/main-launch.ts): with no `--settings` of the
 * owner's, Talos's own is added, the launch file when the launch has written it, else the guards' file when installed. The owner's
 * own `--settings` stays where it is. Read only: the launch itself is not repeated here.
 */
function launchArgs(args: string[], talosHome: string): string[] {
  if (lastFlagValue(args, '--settings') !== undefined) return args
  if (existsSync(mainLaunchPath(talosHome))) return ['--settings', mainLaunchPath(talosHome), ...args]
  if (existsSync(guardsFile(talosHome))) return ['--settings', guardsFile(talosHome), ...args]
  return args
}

/**
 * The configured ceiling on this install, as the planner reads it for every thread session (supervisor/main-mode.ts: one
 * implementation, so what a TASK claims is what the threads run with), or undefined when it cannot be known here: no
 * supervisor.json, a file that is not what it should be, or a mode flag that is not one of the six names. The owner's arguments
 * come from supervisor.json (on the Mac app's own home with none there, from desktop.json: mac-main.ts) and the guards'
 * settings are added as the launch adds them; the mode flag (`--permission-mode`, which the permission_mode tool changes)
 * outranks the settings. A settings mode that Claude Code does not
 * know, or a `--settings` that cannot be read, is `plan` (the planner's own rule). `managedDir` is for tests.
 */
export function ownFleetMode(
  ctx: Pick<BridgeContext, 'paths' | 'env' | 'config'>,
  io: { managedDir?: string } = {},
): FleetModeT | undefined {
  return configuredFleetMode(ctx.paths.home, ctx.env.userHome, () => ctx.config.config, io.managedDir)
}

export function configuredFleetMode(
  home: string,
  userHome: string,
  config: () => AgentConfigT,
  managedDir = managedSettingsDir(),
): FleetModeT | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(join(home, 'supervisor.json'), 'utf8'))
  } catch {
    return undefined
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const given = o.args === undefined ? ['--dangerously-load-development-channels', 'server:talos-app'] : o.args
  if (!isStrings(given) || typeof o.agent_dir !== 'string') return undefined
  const agentDir =
    o.agent_dir === '~' ? userHome : o.agent_dir.startsWith('~/') ? join(userHome, o.agent_dir.slice(2)) : o.agent_dir
  const chosen =
    o.args === undefined && isMacAppHome(home, userHome) ? macMainArgs(userHome, agentDir, config(), given) : given
  if (!chosen) return undefined
  const args = launchArgs(chosen, home)
  const inputs = { agentDir, talosHome: home, claudeDir: mainClaudeDir({}, userHome) }
  const managed = managedSettings(managedDir, agentDir)
  const own = mainSettings(args, agentDir)
  const settings = mainMode(inputs, own, managed.modes, settingSources(args))
  const mode = modeOf(args, settings)
  // bypass ruled out on this machine (managed settings, restricted mode, Main's own settings, a locked chain): Main runs a bypass mode as
  // default, so a TASK never claims more than that (the planner's ceiling, the same rule)
  if (bypassRuledOut(inputs, args, {}, own, managed.bypassDisabled, settingSources(args))) {
    if (mode.name === 'bypassPermissions') return 'default'
  }
  // a mode flag that is not one of the six names cannot be ranked here: unknown (the sender sends no TASK, the receiver refuses)
  return parseFleetMode(mode.name ?? 'default')
}

/**
 * The limit a TASK carries: its observed mode capped by policy, narrowed again by `asked` when a caller passes one (it can
 * only narrow). Both readings are required: a caller that could not make one has no limit to send.
 */
export function callerLimit(policy: FleetModeT, active: FleetModeT, asked?: FleetModeT): FleetModeT {
  const own = narrower(active, policy)
  return asked === undefined ? own : narrower(own, asked)
}

/** `why` is for the owner's row; `reply` is the plain line the sender gets back (no path, no secret). */
export type LandingMode = { ok: true; mode: FleetModeT } | { ok: false; why: string; reply: string }

/**
 * What a TASK that arrived may run at: the narrower of the caller's limit and this machine's own mode, or a refusal. The lead's
 * session already runs in this machine's own mode and cannot be narrowed for one job, so a caller's limit narrower than that is
 * refused rather than run wider than the caller allowed. Missing, unknown or malformed limits, and an own mode that cannot be read,
 * are refused too.
 */
export function landingMode(sent: unknown, own: FleetModeT | undefined, ceiling?: FleetModeT): LandingMode {
  if (sent === undefined)
    return {
      ok: false,
      why: 'it carries no mode limit (the sending machine needs updating)',
      reply: 'your Talos needs an update to send its mode',
    }
  const limit = parseFleetMode(sent)
  // The message schema refuses an unknown limit before a TASK gets here, so this answer is not sent in practice. The check stays:
  // this is the permission boundary and it must not rest on a check made elsewhere (a value that got past it is still refused).
  if (limit === undefined)
    return {
      ok: false,
      why: 'its mode limit is not one of the known modes',
      reply: 'the mode limit on your task is not valid',
    }
  if (own === undefined)
    return {
      ok: false,
      why: "this machine's own mode cannot be read, so no limit can be matched to it",
      reply: 'the mode this machine runs in could not be read',
    }
  if (ceiling && incomparable(ceiling, own))
    return {
      ok: false,
      why: `the lead runs in ${own} mode, which cannot be compared with the local limit of ${ceiling}`,
      reply: 'the receiving lead is running in a mode that does not match its local permission limit',
    }
  if (ceiling && isNarrower(ceiling, own))
    return {
      ok: false,
      why: `the lead runs in ${own} mode, above the local limit of ${ceiling}`,
      reply: 'the receiving lead is running above its local permission limit',
    }
  if (incomparable(limit, own))
    return {
      ok: false,
      why: `the sender's limit (${limit}) and the mode this machine's fleet lead runs in (${own}) cannot be ranked against each other: plan is read-only, dontAsk runs allowlisted edits and commands`,
      reply: `this machine runs in ${own} mode; your session is in ${limit} mode, and neither is narrower than the other`,
    }
  const mode = narrower(own, limit)
  if (isNarrower(mode, own))
    return {
      ok: false,
      why: `the sender's limit (${limit}) is narrower than the mode this machine's fleet lead runs in (${own}), which cannot be narrowed for one job`,
      reply: `this machine runs in ${own} mode; your session is in ${limit} mode, which is narrower, and a running lead cannot be narrowed for one job`,
    }
  return { ok: true, mode }
}
