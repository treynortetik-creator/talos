// The mode Main runs in, read once for everyone who needs it: the planner (the ceiling of every thread session) and the fleet (the
// mode a TASK from this machine claims). One implementation, so what fleet_send stamps is what the threads run with.
import {
  chainBypassLocked,
  knownMode,
  type MainSettings,
  mainDefaultMode,
  narrowestMode,
  restricted,
  type SettingSource,
} from './worker-policy.ts'

/** The mode no Main runs below: plan is read-only. `default` and dontAsk (allowlisted edits and commands) can do what a Main in plan cannot. */
const NARROWEST_MODE = 'plan'

/** What the mode read needs to know of an install (a subset of the planner's inputs). */
export type MainModeInputs = {
  agentDir: string
  talosHome: string
  claudeDir: string
  audit?: ((event: string, fields?: Record<string, string>) => void) | undefined
}

/**
 * The mode Main runs in when its arguments name none. With Main's own --settings, that file's mode (flag settings outrank the
 * project's and the user's); the guards' file is then not Main's settings and is not read (the Mac's guardsActive). A --settings
 * that cannot be read, or any mode that is not one Claude Code knows, is never guessed at: the narrowest mode, `plan` (rank 0,
 * below `default`: Main may well be in plan mode), and an audit line. Never the Mac's looser readings (it reads neither file then).
 * `sources` is what Main's `--setting-sources` loads (settingSources(args, env)).
 */
export function mainMode(
  i: MainModeInputs,
  own: MainSettings,
  managedModes: string[],
  sources: Set<SettingSource> | null,
): string | null {
  if (own.kind === 'unreadable') {
    i.audit?.('worker_ceiling_narrowed', { why: 'main_settings_unreadable', settings: own.what.slice(0, 200) })
    return NARROWEST_MODE
  }
  // Main's own --settings, then the sources Main loads (--setting-sources)
  const chain =
    own.kind === 'mode' ? own.mode : mainDefaultMode(i.agentDir, i.talosHome, i.claudeDir, own.kind === 'none', sources)
  if (chain !== null && !knownMode(chain)) {
    i.audit?.('worker_ceiling_narrowed', { why: 'unknown_mode', mode: chain.slice(0, 40) })
    return NARROWEST_MODE
  }
  // managed settings outrank those, but a higher managed source this cannot see (server-managed, MDM) can set the file aside
  // ("first-wins"): so the narrowest of every managed document's mode and the chain's, never wider than what Main runs
  const mode = managedModes.length > 0 ? narrowestMode([...managedModes, chain ?? 'default']) : chain
  if (mode !== null && !knownMode(mode)) {
    i.audit?.('worker_ceiling_narrowed', { why: 'unknown_mode', mode: mode.slice(0, 40) })
    return NARROWEST_MODE
  }
  return mode
}

/**
 * Bypass is ruled out for Main (managed disableBypassPermissionsMode, restricted mode, Main's own settings turning it off, or a
 * settings chain that locks it): Main then falls through every bypass flag and a bypass mode from settings runs as `default`. One
 * rule for the planner's ceiling and the fleet's own-mode read.
 */
export function bypassRuledOut(
  i: MainModeInputs,
  args: readonly string[],
  env: Record<string, string | undefined>,
  own: MainSettings,
  managedBypassDisabled: boolean,
  sources: Set<SettingSource> | null,
): boolean {
  return (
    managedBypassDisabled ||
    restricted(args, env) ||
    ((own.kind === 'mode' || own.kind === 'no_mode') && own.bypassOff) ||
    chainBypassLocked(i.agentDir, i.talosHome, i.claudeDir, own.kind === 'none', sources)
  )
}
