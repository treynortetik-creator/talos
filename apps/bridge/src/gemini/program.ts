// Google's own program, as the person installed it (`agy`): unmodified, which Google's terms ask for and the lock rests on (fence.ts gives
// the network and the sign-in to it by its path). So its signature is checked before each start. Talos doesn't fetch it yet.
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { resolveOnPath } from '../claude-path.ts'
import { runArgv } from '../exec.ts'
import { olderVersion } from '../sdk-thread/checks.ts'

/** Before it, the program's own file tools could be led around its rules and to its sign-in (its list of changes, 1.5.29, 1.5.30, 1.6.0). */
const FIRST = '1.6.0'
/** Signed by Google for people outside the App Store. */
const GOOGLE = '=anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV"'

/** Is it Google's? Tests put a program of their own in its place. */
export const trust = {
  signed: async (path: string): Promise<boolean> => {
    const argv = ['/usr/bin/codesign', '--verify', '--strict', '-R', GOOGLE, path]
    return (await runArgv(argv, 60_000, { PATH: '/usr/bin:/bin' })).ok
  },
}

/** The program by its real path, or null: there is none that fits. */
export async function findProgram(env: Record<string, string>): Promise<string | null> {
  const named = resolveOnPath('agy', { ...env, PATH: `${env.PATH ?? ''}:${join(env.HOME ?? '', '.local', 'bin')}` })
  if (!named) return null
  const path = realpathSync(named)
  if (!(await trust.signed(path))) return null
  const said = await runArgv([path, '--version'], 15_000, { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
  const version = said.ok ? /\b\d+\.\d+\.\d+/.exec(said.stdout)?.[0] : undefined
  return version && !olderVersion(version, FIRST) ? path : null
}
