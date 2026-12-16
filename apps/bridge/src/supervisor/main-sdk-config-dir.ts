// Which Claude config folder (CLAUDE_CONFIG_DIR) Main's SDK child runs under. It must be the one Main's CLI pane uses: the folder holds the
// sign-in, the settings, the hooks and the conversation, so another folder is another account and `--resume` finds nothing (#1811).
// MAIN_LOGIN_ENV leaves the variable out of the login environment on purpose, so it is added here, for Main's SDK child only, from the
// one place the pane's value is recorded:
//   a Mac: sdk-host/login-env.json only, the environment the app starts Main's pane with. The app's pane never reads supervisor.json's
//     `env`, so that must not override it here;
//   elsewhere: this supervisor starts the pane itself from the same settings, so only the settings' `env` can name one.
// The value goes through unchanged (a relative one too: the pane and the child both run in the agent folder).
import type { MainLaunchConfig } from '@talos-app/protocol'
import type { MainDeps } from './main-deps.ts'

/** A path as a comparison key: no trailing slashes. */
const key = (p: string | null | undefined): string | null => (p ? (p.length > 1 ? p.replace(/\/+$/, '') : p) : null)

/** The folder the SDK child gets (null: none). Empty is none: Claude Code reads an empty value as unset. */
export function sdkConfigDir(
  appLogin: Record<string, string> | null | undefined,
  settingsEnv: Record<string, string>,
  onMac: boolean,
): string | null {
  return (onMac ? appLogin?.CLAUDE_CONFIG_DIR : settingsEnv.CLAUDE_CONFIG_DIR) || null
}

/**
 * Why a switch from the pane to the SDK must not go ahead (null: it may), decided before the pane is stopped. `pane` is the
 * environment the running pane has (launchEnv): unknown, or a different folder than the child would get, is a refusal.
 */
export function configDirRefusal(
  want: string | null,
  pane: { known: boolean; env: Record<string, string> } | null,
): string | null {
  if (!pane?.known)
    return 'Main stays on the terminal: Talos cannot read which Claude config folder the running terminal uses, so it cannot be sure the SDK would run under the same account. Restart Main on the terminal, then switch again.'
  const have = pane.env.CLAUDE_CONFIG_DIR || null
  if (key(have) === key(want)) return null
  const name = (p: string | null) => p ?? 'the default one'
  return `Main stays on the terminal: it runs with the Claude config folder ${name(have)}, but the SDK would use ${name(want)}, which is another account's settings and conversations. Make them the same, then switch again.`
}

type Deps = Pick<MainDeps, 'config' | 'macSdk'>
const wanted = (d: Deps, env: Record<string, string>) => sdkConfigDir(d.macSdk?.loginEnv(), env, !!d.macSdk)

/** Sets the child's folder in `env` (Main's environment, built from the login one): the pane's, or none. */
export function launchConfigDir(d: Deps, cfg: MainLaunchConfig, env: Record<string, string>): void {
  const dir = wanted(d, cfg.env)
  if (dir) env.CLAUDE_CONFIG_DIR = dir
  else delete env.CLAUDE_CONFIG_DIR
}

/** Why a switch from the running pane to the SDK must not go ahead (null: it may); asked before the pane is stopped. */
export function switchRefusal(d: Deps, pane: Parameters<typeof configDirRefusal>[1]): string | null {
  const cfg = d.config()
  return 'error' in cfg ? null : configDirRefusal(wanted(d, cfg.env), pane)
}
