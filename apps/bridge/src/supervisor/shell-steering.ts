// What steers the shell Claude Code runs a hook's command in (worker-spec.ts strips it from a worker's environment).

/**
 * What steers the shell Claude Code runs a hook's command in before that command runs (startup files, imported functions,
 * xtrace and its prompt, the loader, a charset module, a prefix Claude Code wraps every command in): never in a worker's
 * environment, whatever the login shell had.
 */
export const SHELL_STEERING_ENV = new Set([
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'ENV',
  'BASH_ENV',
  // what loads code into that shell, or wraps every hook and command Claude Code runs
  'GCONV_PATH',
  'CLAUDE_CODE_SHELL_PREFIX',
])
/** The prefixes of what steers that shell (imported functions, the loader). */
export const SHELL_STEERING_PREFIXES = ['BASH_FUNC_', 'LD_', 'DYLD_'] as const
export const shellSteeringKey = (k: string) =>
  SHELL_STEERING_ENV.has(k) || SHELL_STEERING_PREFIXES.some((p) => k.startsWith(p))
